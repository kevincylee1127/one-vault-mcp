import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { loadConfig, missingSettings, type Config, type Env } from "../config";
import { githubAuthorizeUrl, githubUserIdFromCode, GitHubLoginError, randomToken } from "../auth/github-login";
import { appendAudit, readAudit } from "../perm/audit";
import {
  attachManualClients,
  checkManualRedirect,
  cleanManualName,
  listManualClients,
  MAX_MANUAL_CLIENTS,
  saveManualClients,
  type ManualClient,
} from "../auth/manual-clients";
import { listConnections, pageAction, pageRevokeGrant, pageSetMcpAdmin, type PageAction, type PermDeps } from "../perm/grants";
import { CONNECTION_ID_RE, getSettings } from "../perm/store";
import { GitHubStorage, type VaultStorage } from "../github/storage";
import { errorPage, escapeHtml, htmlResponse, securityHeaders, setupIncompletePage } from "../html";
import { consoleLogger, type Logger } from "../log";
import { parseTrailers, sanitizeOneLine } from "../vault/provenance";
import {
  checkCsrf,
  clearCookie,
  createSession,
  csrfToken,
  getCookie,
  readSession,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  setCookie,
  STATE_COOKIE,
  STATE_TTL_SECONDS,
  type AdminSession,
} from "./session";

/**
 * /admin (design v25): owner-only page on the same Worker.
 * - Sign-in: GitHub OAuth + ALLOWED_GITHUB_USER_IDS, re-checked on every request.
 * - Lists this user's grants, revokes one grant (POST + CSRF token + Origin check).
 * - Recent writes parsed from commit trailers (one GitHub commits API call per page view).
 * - No caching, no framing; nothing is written to KV except by revokeGrant() itself.
 */

const MCP_PATH = "/mcp";
export const ADMIN_CALLBACK_PATH = "/admin/callback";
const RECENT_COMMITS = 50;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PAGE_ACTIONS = new Set<PageAction>(["allow_write", "remove_write", "confirm_admin", "decline_admin", "make_admin", "revoke_admin", "restore_admin"]);

export interface AdminDeps {
  log?: Logger;
  fetcher?: typeof fetch;
  storage?: (cfg: Config) => VaultStorage;
  now?: () => number;
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 303, headers });
}

/** Same-origin check for POSTs, on top of the CSRF token (defence in depth). */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  const self = new URL(request.url).origin;
  // Our pages send Referrer-Policy: no-referrer, so browsers send "Origin: null" on our own
  // form posts (Fetch spec). Treat "null" as no Origin and rely on Sec-Fetch-Site instead.
  if (origin && origin !== "null") return origin === self;
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  return fetchSite === "same-origin";
}

async function currentSession(request: Request, cfg: Config, now: number): Promise<AdminSession | null> {
  if (!cfg.githubClientSecret) return null;
  const session = await readSession(cfg.githubClientSecret, getCookie(request, SESSION_COOKIE), now);
  if (!session) return null;
  // Removing someone from the allowlist ends their admin session immediately.
  if (!cfg.allowedUserIds.has(session.userId)) return null;
  return session;
}

export async function handleAdmin(request: Request, env: Env, deps: AdminDeps = {}): Promise<Response> {
  // The page lists every connection, so it always needs the apps added by hand.
  const cfg = await attachManualClients(loadConfig(env), env.OAUTH_KV, null, true);
  const log = deps.log ?? consoleLogger;
  const now = (deps.now ?? Date.now)();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  const missing = missingSettings(env);
  if (missing.length > 0) return setupIncompletePage(missing);

  if (path === "/admin/login" && request.method === "GET") {
    const state = randomToken(24);
    const verifier = randomToken(48);
    const headers = new Headers();
    headers.append("Set-Cookie", setCookie(STATE_COOKIE, `${state}.${verifier}`, STATE_TTL_SECONDS, "Lax"));
    const location = await githubAuthorizeUrl({
      clientId: cfg.githubClientId,
      redirectUri: new URL(ADMIN_CALLBACK_PATH, request.url).toString(),
      state,
      verifier,
    });
    return redirect(location, headers);
  }

  if (path === ADMIN_CALLBACK_PATH && request.method === "GET") {
    const cookie = getCookie(request, STATE_COOKIE) ?? "";
    const [state, verifier] = cookie.split(".");
    const headers = new Headers();
    headers.append("Set-Cookie", clearCookie(STATE_COOKIE));
    if (!state || !verifier || url.searchParams.get("state") !== state) {
      return errorPage("Sign-in failed", "This sign-in link expired or was opened in another browser. Start again at /admin.", 400);
    }
    const code = url.searchParams.get("code");
    if (!code) return errorPage("Sign-in failed", "GitHub did not return a code.", 400);
    let userId: string;
    try {
      userId = await githubUserIdFromCode(
        {
          clientId: cfg.githubClientId,
          clientSecret: cfg.githubClientSecret,
          code,
          redirectUri: new URL(ADMIN_CALLBACK_PATH, request.url).toString(),
          verifier,
        },
        deps.fetcher ?? fetch,
      );
    } catch (error) {
      if (error instanceof GitHubLoginError) return errorPage("Sign-in failed", error.message, 502);
      throw error;
    }
    if (!cfg.allowedUserIds.has(userId)) {
      log({ event: "admin_login_refused", user: userId, result: "not_allowlisted" });
      return errorPage("Not allowed", "This GitHub account is not allowed to use this page.", 403);
    }
    headers.append("Set-Cookie", setCookie(SESSION_COOKIE, await createSession(cfg.githubClientSecret, userId, now), SESSION_TTL_SECONDS, "Lax"));
    log({ event: "admin_login", user: userId, result: "ok" });
    return redirect("/admin", headers);
  }

  const session = await currentSession(request, cfg, now);

  if (request.method === "POST") {
    if (!session) return errorPage("Signed out", "Your admin session ended. Sign in again at /admin.", 401);
    if (!sameOrigin(request)) return errorPage("Refused", "Cross-site request refused.", 403);
    const form = await request.formData();
    if (!(await checkCsrf(cfg.githubClientSecret, session, String(form.get("csrf") ?? "")))) {
      return errorPage("Refused", "Invalid or missing form token. Reload /admin and try again.", 403);
    }
    const perm = await permDeps(env, cfg, deps, log);
    if (path === "/admin/revoke") {
      const grantId = String(form.get("grant_id") ?? "");
      if (!GRANT_ID_RE.test(grantId)) return errorPage("Bad request", "Invalid grant ID.", 400);
      const r = await pageRevokeGrant(perm, session.userId, grantId);
      return redirect(`/admin?revoked=1${r.auditOk ? "" : "&audit=failed"}`);
    }
    if (path === "/admin/perm") {
      const action = String(form.get("action") ?? "") as PageAction;
      const connectionId = String(form.get("connection_id") ?? "");
      if (!PAGE_ACTIONS.has(action) || !CONNECTION_ID_RE.test(connectionId)) return errorPage("Bad request", "Invalid action.", 400);
      const r = await pageAction(perm, session.userId, action, connectionId);
      const q = new URLSearchParams({ msg: r.message });
      if (!r.auditOk) q.set("audit", "failed");
      return redirect(`/admin?${q}`);
    }
    if (path === "/admin/mcp-admin") {
      const disabled = String(form.get("disabled") ?? "") === "1";
      const r = await pageSetMcpAdmin(perm, session.userId, disabled);
      const q = new URLSearchParams({ msg: r.message });
      if (!r.auditOk) q.set("audit", "failed");
      return redirect(`/admin?${q}`);
    }
    if (path === "/admin/apps/add") {
      return addManualApp(request, env, perm, session, String(form.get("name") ?? ""), String(form.get("redirect_uri") ?? ""), now, hidden(await csrfToken(cfg.githubClientSecret, session)));
    }
    if (path === "/admin/apps/remove") {
      const r = await removeManualApp(env, perm, session, String(form.get("client_id") ?? ""));
      const q = new URLSearchParams({ msg: r.message });
      if (!r.auditOk) q.set("audit", "failed");
      return redirect(`/admin?${q}`);
    }
    if (path === "/admin/logout") {
      const headers = new Headers();
      headers.append("Set-Cookie", clearCookie(SESSION_COOKIE));
      return redirect("/admin", headers);
    }
    return errorPage("Not found", "No such action.", 404);
  }

  if (request.method !== "GET" || path !== "/admin") return errorPage("Not found", "No such page.", 404);

  if (!session) {
    return htmlResponse(
      "Admin",
      `<h1>Vault server admin</h1><p>Sign in with the GitHub account listed in <code>ALLOWED_GITHUB_USER_IDS</code>.</p><p><a href="/admin/login">Sign in with GitHub</a></p>`,
    );
  }

  return dashboard(request, env, cfg, session, deps);
}

async function permDeps(env: Env, cfg: Config, deps: AdminDeps, log: Logger): Promise<PermDeps> {
  return {
    oauth: env.OAUTH_PROVIDER as OAuthHelpers,
    kv: env.OAUTH_KV,
    cfg,
    settings: await getSettings(env.OAUTH_KV),
    storage: storageFor(cfg, deps),
    log,
    ...(deps.now ? { now: deps.now } : {}),
  };
}

function storageFor(cfg: Config, deps: AdminDeps): VaultStorage {
  return (deps.storage ?? ((c: Config) => new GitHubStorage(c.githubToken, c.vaultRepo)))(cfg);
}

const hidden = (csrf: string) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;

/**
 * Add an app by hand (design 附錄 D): a confidential client bound to one exact
 * redirect URI. The secret is shown once on this response and never again.
 */
async function addManualApp(request: Request, env: Env, perm: PermDeps, session: AdminSession, rawName: string, rawRedirect: string, now: number, csrfField: string): Promise<Response> {
  const name = cleanManualName(rawName);
  if (!name) return errorPage("Bad request", "Give the app a name (for example Gemini).", 400);
  const self = new URL(request.url).origin;
  const r = checkManualRedirect(rawRedirect, self);
  if (!r.ok) return errorPage("Bad request", r.reason, 400);
  const existing = await listManualClients(env.OAUTH_KV);
  if (existing.length >= MAX_MANUAL_CLIENTS) return errorPage("Limit reached", `At most ${MAX_MANUAL_CLIENTS} apps can be added by hand. Remove one first.`, 400);
  if (existing.some((c) => c.redirectUri === r.uri)) return errorPage("Already added", "An app with this redirect URI is already on the list. Remove it first to get a new secret.", 400);
  let created;
  try {
    // No token_endpoint_auth_method: the library then accepts the secret in a Basic header or the form body.
    created = await perm.oauth.createClient({ clientName: name, redirectUris: [r.uri], grantTypes: ["authorization_code", "refresh_token"], responseTypes: ["code"] });
  } catch {
    return errorPage("Bad request", "The OAuth library refused this redirect URI.", 400);
  }
  if (!created.clientSecret) return errorPage("Error", "No client secret was created.", 500);
  const record: ManualClient = { clientId: created.clientId, name, redirectUri: r.uri, createdAt: now, createdBy: session.userId };
  await saveManualClients(env.OAUTH_KV, [...existing, record]);
  let auditOk = true;
  try {
    await appendAudit(perm.storage, { action: "add_app", via: "admin-page", userId: session.userId, targetClient: created.clientId, targetName: name, note: `redirect host ${new URL(r.uri).host}` }, new Date(now));
  } catch {
    auditOk = false;
  }
  perm.log({ event: "manual_app_added", user: session.userId, client: created.clientId, result: "ok" });
  const mcpUrl = new URL(MCP_PATH, request.url).toString();
  const body = `<h1>${escapeHtml(name)} added</h1>
${auditOk ? "" : `<p class="danger">The app was added, but it could not be written to the audit log in the vault.</p>`}
<p class="warn"><strong>Copy the client secret now.</strong> It is shown only on this page. If you lose it, remove the app and add it again.</p>
<table>
<tr><th>Server URL</th><td><code>${escapeHtml(mcpUrl)}</code></td></tr>
<tr><th>Client ID</th><td><code>${escapeHtml(created.clientId)}</code></td></tr>
<tr><th>Client secret</th><td><code>${escapeHtml(created.clientSecret)}</code></td></tr>
<tr><th>Redirect URI</th><td><code>${escapeHtml(r.uri)}</code></td></tr>
</table>
<p>Paste the client ID and secret into the app's advanced connection settings, then connect. You will still see the consent page and sign in with GitHub, and the connection starts read-only. It can take up to a minute before every Cloudflare location knows the new app.</p>
<p>Never paste the secret into a chat with an AI.</p>
<form method="post" action="/admin/logout">${csrfField}<button type="submit">Sign out</button></form>
<p><a href="/admin">Back to admin</a></p>`;
  return htmlResponse("App added", body, 200, securityHeaders(["'self'"]));
}

/** Remove an app added by hand: delete the client (the library revokes all its grants and tokens). */
async function removeManualApp(env: Env, perm: PermDeps, session: AdminSession, clientId: string): Promise<{ message: string; auditOk: boolean }> {
  const existing = await listManualClients(env.OAUTH_KV);
  const target = existing.find((c) => c.clientId === clientId);
  if (!target) return { message: "No such app on the list.", auditOk: true };
  await saveManualClients(env.OAUTH_KV, existing.filter((c) => c.clientId !== clientId));
  await perm.oauth.deleteClient(clientId);
  let auditOk = true;
  try {
    await appendAudit(perm.storage, { action: "remove_app", via: "admin-page", userId: session.userId, targetClient: clientId, targetName: target.name });
  } catch {
    auditOk = false;
  }
  perm.log({ event: "manual_app_removed", user: session.userId, client: clientId, result: "ok" });
  return { message: `${target.name} removed. Its connections are revoked and its secret no longer works.`, auditOk };
}

const utc = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;

async function dashboard(request: Request, env: Env, cfg: Config, session: AdminSession, deps: AdminDeps): Promise<Response> {
  const csrf = await csrfToken(cfg.githubClientSecret, session);
  const perm = await permDeps(env, cfg, deps, deps.log ?? consoleLogger);
  const conns = await listConnections(perm, session.userId);
  const hidden = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
  const btn = (action: PageAction, id: string, label: string) =>
    `<form method="post" action="/admin/perm" style="display:inline">${hidden}<input type="hidden" name="action" value="${action}"><input type="hidden" name="connection_id" value="${escapeHtml(id)}"><button type="submit">${escapeHtml(label)}</button></form>`;

  const promotions = conns.filter((c) => c.pendingAdmin && c.connectionId);
  const promoHtml = promotions.length
    ? `<h2>Admin promotions waiting for you</h2><p class="warn">An admin AI asked to make these connections admins. Confirm only if <strong>you</strong> asked it to.</p><table><tr><th>App</th><th>Requested by</th><th>Expires</th><th></th></tr>${promotions
        .map((c) => {
          const by = conns.find((x) => x.connectionId === c.pendingAdmin!.requestedBy);
          return `<tr><td>${escapeHtml(c.clientName)}${c.nameVerified ? "" : " <span class=muted>(unverified name)</span>"}<br><span class="muted">${escapeHtml(c.clientId)} · ${escapeHtml(c.connectionId)}</span></td><td>${escapeHtml(by?.clientName ?? "(connection gone)")}<br><span class="muted">${escapeHtml(c.pendingAdmin!.requestedBy)}</span></td><td>${utc(c.pendingAdmin!.expiresAt)}</td><td>${btn("confirm_admin", c.connectionId!, "Confirm admin")} ${btn("decline_admin", c.connectionId!, "Decline")}</td></tr>`;
        })
        .join("")}</table>`
    : "";

  const grantRows = conns
    .map((c) => {
      const id = c.connectionId;
      const writeCell = c.canWrite
        ? "<strong>Yes</strong>"
        : c.writeApproved
          ? "Approved, but currently off (ENABLE_WRITES / WRITE_CLIENTS / domain)"
          : c.pendingWrite
            ? `No (write request pending until ${utc(c.pendingWrite.expiresAt)})`
            : "No";
      const adminCell = c.isAdmin ? `<strong>Admin</strong> <span class="muted">(${c.adminSource === "bootstrap" ? "BOOTSTRAP_ADMIN_CLIENTS" : "granted on /admin"})</span>` : c.record?.adminRevoked ? "Removed" : "—";
      const actions = id
        ? [
            c.writeApproved ? btn("remove_write", id, "Remove writes") : btn("allow_write", id, "Allow writes"),
            c.adminSource !== null ? btn("revoke_admin", id, "Remove admin") : c.record?.adminRevoked ? btn("restore_admin", id, "Restore admin") : btn("make_admin", id, "Make admin"),
          ].join(" ")
        : `<span class="muted">Made before v0.2 permissions: revoke and reconnect.</span>`;
      return `<tr><td>${escapeHtml(c.clientName)}${c.nameVerified ? "" : " <span class=muted>(unverified name)</span>"}<br><span class="muted">${escapeHtml(c.clientId)}${id ? ` · ${escapeHtml(id)}` : ""}</span>${c.clientAllowed ? "" : "<br><strong>Blocked: not in ALLOWED_CLIENT_DOMAINS</strong>"}</td>
<td>${utc(c.createdAt * 1000)}</td><td>${writeCell}</td><td>${adminCell}</td>
<td>${actions}<form method="post" action="/admin/revoke" style="display:inline">${hidden}<input type="hidden" name="grant_id" value="${escapeHtml(c.grantId)}"><button type="submit">Revoke</button></form></td></tr>`;
    })
    .join("");

  const storage = storageFor(cfg, deps);
  let writesHtml: string;
  try {
    const commits = await storage.listCommits(RECENT_COMMITS);
    const rows = commits
      .map((c) => ({ c, t: parseTrailers(c.message) }))
      .filter((x) => x.t !== null)
      .map(({ c, t }) => {
        const link = /^https:\/\/github\.com\//.test(c.htmlUrl) ? `<a href="${escapeHtml(c.htmlUrl)}" rel="noreferrer">${escapeHtml(c.sha.slice(0, 7))}</a>` : escapeHtml(c.sha.slice(0, 7));
        return `<tr><td>${escapeHtml(c.date.replace("T", " ").replace("Z", " UTC"))}</td><td>${escapeHtml(t!.writtenBy)}<br><span class="muted">${escapeHtml(t!.clientId)}</span></td><td>${escapeHtml(t!.tool)}</td><td>${escapeHtml(t!.path ?? t!.subject)}</td><td>${link}</td></tr>`;
      })
      .join("");
    writesHtml = rows
      ? `<table><tr><th>Time</th><th>App</th><th>Tool</th><th>Path</th><th>Commit</th></tr>${rows}</table>`
      : `<p class="muted">No server writes in the latest ${RECENT_COMMITS} commits.</p>`;
  } catch {
    writesHtml = `<p class="muted">Could not load recent commits from GitHub.</p>`;
  }

  let auditHtml: string;
  try {
    const entries = await readAudit(storage, new Date((deps.now ?? Date.now)()));
    auditHtml = entries.length
      ? `<table><tr><th>Time (UTC)</th><th>Change</th><th>Details</th></tr>${entries.map((e) => `<tr><td>${escapeHtml(e.time)}</td><td>${escapeHtml(e.action)}</td><td class="muted">${escapeHtml(e.rest)}</td></tr>`).join("")}</table>`
      : `<p class="muted">No permission changes recorded this month or last month.</p>`;
  } catch {
    auditHtml = `<p class="muted">Could not load the audit log from GitHub.</p>`;
  }

  const q = new URL(request.url).searchParams;
  const flash = [
    q.get("revoked") === "1" ? `<p class="warn">Grant revoked. That connection must sign in again.</p>` : "",
    q.get("msg") ? `<p class="warn">${escapeHtml(q.get("msg"))}</p>` : "",
    q.get("audit") === "failed" ? `<p class="danger">The change was made, but it could not be written to the audit log in the vault (GitHub error or read-only token).</p>` : "",
  ].join("");
  const manual = await listManualClients(env.OAUTH_KV);
  const manualRows = manual
    .map(
      (m) =>
        `<tr><td>${escapeHtml(m.name)}<br><span class="muted">${escapeHtml(m.clientId)}</span></td><td><code>${escapeHtml(m.redirectUri)}</code></td><td>${utc(m.createdAt)}</td><td><form method="post" action="/admin/apps/remove" style="display:inline">${hidden}<input type="hidden" name="client_id" value="${escapeHtml(m.clientId)}"><button type="submit">Remove</button></form></td></tr>`,
    )
    .join("");
  const manualHtml = `<h2>Apps added by hand</h2>
<p class="muted">For apps that cannot prove their name with a domain (for example the Gemini app). Each one gets its own client ID and secret and may only send access to the one redirect URI you paste. Dynamic registration stays ${cfg.enableDcr ? "<strong>on</strong> (ENABLE_DCR=true)" : "off"}.</p>
${manual.length ? `<table><tr><th>App</th><th>Redirect URI</th><th>Added</th><th></th></tr>${manualRows}</table>` : `<p class="muted">None yet.</p>`}
${manual.length < MAX_MANUAL_CLIENTS
  ? `<form method="post" action="/admin/apps/add">${hidden}
<p><label>App name <input name="name" maxlength="40" required placeholder="Gemini"></label></p>
<p><label>Redirect URI from the app <input name="redirect_uri" maxlength="512" size="70" required placeholder="https://oauth-redirect.googleusercontent.com/r/..."></label></p>
<p><button type="submit">Add app and show its secret</button></p></form>`
  : `<p class="muted">Limit of ${MAX_MANUAL_CLIENTS} reached.</p>`}`;
  const adminState = !cfg.enableMcpAdmin
    ? "MCP admin tools are <strong>off</strong> (ENABLE_MCP_ADMIN is not true)."
    : perm.settings.mcpAdminDisabled
      ? "MCP admin tools are <strong>switched off by the emergency switch</strong> below."
      : "MCP admin tools are <strong>on</strong>.";
  const emergency = cfg.enableMcpAdmin
    ? `<h2>Emergency</h2><p>If an admin AI may be compromised, turn MCP admin off for every connection right away, then revoke its connection above.</p>
<form method="post" action="/admin/mcp-admin">${hidden}<input type="hidden" name="disabled" value="${perm.settings.mcpAdminDisabled ? "0" : "1"}"><button type="submit">${perm.settings.mcpAdminDisabled ? "Turn MCP admin back on" : "Turn MCP admin OFF for everyone"}</button></form>`
    : "";
  const body = `<h1>Vault server admin</h1>${flash}
<p class="muted">Writes are ${cfg.enableWrites ? "<strong>enabled</strong>" : "disabled"} on this server. ${adminState} Signed in as GitHub user ID ${escapeHtml(session.userId)}.</p>
${promoHtml}
<h2>Connected apps</h2>
${conns.length ? `<table><tr><th>App</th><th>Connected</th><th>Can write</th><th>Admin</th><th></th></tr>${grantRows}</table>` : `<p class="muted">No connected apps.</p>`}
<p class="muted">Each row is one connection (one device or account of an app). Revoking removes one connection. To cut off every connection of an app, remove its domain from ALLOWED_CLIENT_DOMAINS. Changes can take up to a minute to reach every Cloudflare location.</p>
${manualHtml}
${emergency}
<h2>Permission changes (audit log)</h2>
${auditHtml}
<h2>Recent writes</h2>
${writesHtml}
<p class="muted">Trailers and the audit log can be forged by anyone with write access to the repo (you, or a leaked token).</p>
<form method="post" action="/admin/logout">${hidden}<button type="submit">Sign out</button></form>`;
  return htmlResponse("Admin", body, 200, securityHeaders(["'self'"]));
}
