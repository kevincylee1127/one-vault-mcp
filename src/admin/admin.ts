import type { GrantSummary, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { loadConfig, type Config, type Env } from "../config";
import { githubAuthorizeUrl, githubUserIdFromCode, GitHubLoginError, randomToken } from "../auth/github-login";
import { checkClient } from "../auth/policy";
import { GitHubStorage, type VaultStorage } from "../github/storage";
import { errorPage, escapeHtml, htmlResponse, securityHeaders } from "../html";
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

export const ADMIN_CALLBACK_PATH = "/admin/callback";
const RECENT_COMMITS = 50;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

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
  if (origin) return origin === self;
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
  const cfg = loadConfig(env);
  const log = deps.log ?? consoleLogger;
  const now = (deps.now ?? Date.now)();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (!cfg.githubClientId || !cfg.githubClientSecret) {
    return errorPage("Not configured", "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set.", 500);
  }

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
    if (path === "/admin/revoke") {
      const grantId = String(form.get("grant_id") ?? "");
      if (!GRANT_ID_RE.test(grantId)) return errorPage("Bad request", "Invalid grant ID.", 400);
      const oauth = env.OAUTH_PROVIDER as OAuthHelpers;
      // Scoped to the signed-in user's own grants (key grant:{userId}:{grantId}).
      await oauth.revokeGrant(grantId, session.userId);
      log({ event: "grant_revoked", user: session.userId, result: "ok" });
      return redirect("/admin?revoked=1");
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

async function dashboard(request: Request, env: Env, cfg: Config, session: AdminSession, deps: AdminDeps): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER as OAuthHelpers;
  const csrf = await csrfToken(cfg.githubClientSecret, session);
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page = await oauth.listUserGrants(session.userId, { limit: 100, ...(cursor ? { cursor } : {}) });
    grants.push(...page.items);
    cursor = page.cursor;
    if (!cursor) break;
  }
  grants.sort((a, b) => b.createdAt - a.createdAt);

  const grantRows = grants
    .map((g) => {
      const md = (g.metadata ?? {}) as { clientName?: string; nameVerified?: boolean; write?: boolean };
      const name = sanitizeOneLine(md.clientName ?? "", 64) || "(unnamed app)";
      const tickedWrite = md.write === true && g.scope.includes("vault:write");
      const effective = tickedWrite && cfg.enableWrites && cfg.writeClients.has(g.clientId);
      const allowed = checkClient(g.clientId, cfg).allowed;
      const writeCell = !tickedWrite ? "No" : effective ? "<strong>Yes</strong>" : "Ticked, but currently off (ENABLE_WRITES / WRITE_CLIENTS)";
      return `<tr><td>${escapeHtml(name)}${md.nameVerified ? "" : " <span class=muted>(unverified name)</span>"}<br><span class="muted">${escapeHtml(g.clientId)}</span>${allowed ? "" : "<br><strong>Blocked: not in ALLOWED_CLIENT_DOMAINS</strong>"}</td>
<td>${escapeHtml(new Date(g.createdAt * 1000).toISOString().replace("T", " ").slice(0, 16))} UTC</td><td>${writeCell}</td>
<td><form method="post" action="/admin/revoke"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="grant_id" value="${escapeHtml(g.id)}"><button type="submit">Revoke</button></form></td></tr>`;
    })
    .join("");

  let writesHtml: string;
  try {
    const storage = (deps.storage ?? ((c: Config) => new GitHubStorage(c.githubToken, c.vaultRepo)))(cfg);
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

  const revoked = new URL(request.url).searchParams.get("revoked") === "1" ? `<p class="warn">Grant revoked. That connection must sign in again.</p>` : "";
  const body = `<h1>Vault server admin</h1>${revoked}
<p class="muted">Writes are ${cfg.enableWrites ? "<strong>enabled</strong>" : "disabled"} on this server. Signed in as GitHub user ID ${escapeHtml(session.userId)}.</p>
<h2>Connected apps</h2>
${grants.length ? `<table><tr><th>App</th><th>Connected</th><th>Can write</th><th></th></tr>${grantRows}</table>` : `<p class="muted">No connected apps.</p>`}
<p class="muted">Revoking removes one connection. To cut off every connection of an app, remove its domain from ALLOWED_CLIENT_DOMAINS.</p>
<h2>Recent writes</h2>
${writesHtml}
<p class="muted">Trailers can be forged by anyone with write access to the repo (you, or a leaked token).</p>
<form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Sign out</button></form>`;
  return htmlResponse("Admin", body, 200, securityHeaders(["'self'"]));
}
