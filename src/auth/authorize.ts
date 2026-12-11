import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { loadConfig, SCOPE_READ, type Config, type Env } from "../config";
import { GitHubStorage } from "../github/storage";
import { appendAudit } from "../perm/audit";
import {
  formatCode,
  getSettings,
  hashCode,
  newConnectionId,
  newPairingCode,
  PENDING_TTL_MS,
  putConnection,
  shouldCreatePending,
  type ConnectionRecord,
} from "../perm/store";
import { errorPage, escapeHtml, htmlResponse, mergeHeaders, securityHeaders } from "../html";
import { consoleLogger, type Logger } from "../log";
import { sanitizeOneLine } from "../vault/provenance";
import { githubAuthorizeUrl, githubUserIdFromCode, GitHubLoginError, randomToken } from "./github-login";
import { attachManualClients } from "./manual-clients";
import { checkClient, type ClientDecision, type GrantMetadata, type GrantProps } from "./policy";

/**
 * /authorize and /callback. Order (audit A1): our client allowlist check
 * (no KV) → library parse → consent page (every time, never remembered) →
 * GitHub sign-in → numeric user ID allowlist → grant.
 */

export const CALLBACK_PATH = "/callback";

interface UpstreamData {
  verifier: string;
  clientName: string;
  nameVerified: boolean;
}

export function clientRefusedPage(decision: Exclude<ClientDecision, { allowed: true }>): Response {
  if (decision.reason === "domain_not_allowed") {
    return htmlResponse(
      "App not allowed",
      `<h1>This app is not allowed to connect</h1>
<p>The app identifies itself from <strong>${escapeHtml(decision.host || "(unknown host)")}</strong>, which is not in <code>ALLOWED_CLIENT_DOMAINS</code>.</p>
<p>If you started this connection yourself and trust this app, add exactly that host name to <code>ALLOWED_CLIENT_DOMAINS</code> and connect again. If you did not start it, close this page.</p>`,
      403,
    );
  }
  if (decision.reason === "dcr_disabled") {
    return errorPage("App not allowed", "This app did not identify itself with a Client ID Metadata Document, and dynamic registration is turned off on this server.", 403);
  }
  return errorPage("Bad request", "The request has no client_id.", 400);
}

/**
 * v28 (design 附錄 C): there is no write checkbox any more. Every connection
 * starts read-only; write is approved later per connection, by an admin AI
 * with the one-time code shown after sign-in, or on /admin.
 */
function writeNote(cfg: Config): string {
  if (!cfg.enableWrites) return `<p class="muted">This connection will be <strong>read-only</strong>.</p>`;
  return cfg.enableMcpAdmin
    ? `<p class="muted">This connection starts <strong>read-only</strong>. After you sign in you will see a one-time code. Writes are allowed only if you give that code to your admin AI, or allow them on <code>/admin</code>.</p>`
    : `<p class="muted">This connection starts <strong>read-only</strong>. You can allow writes for it later on <code>/admin</code>.</p>`;
}

function consentPage(details: ConsentDescription, handle: string, cfg: Config, decision: ClientDecision): string {
  const name = escapeHtml(sanitizeOneLine(details.clientName, 80) || details.clientId);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong> (verified domain).`
    : decision.allowed && decision.kind === "manual"
      ? `You added this app by hand on <code>/admin</code>. It can only send access to the redirect address you pasted there.`
      : `This app registered itself. <strong>Its name is not verified.</strong>`;
  const loopback = details.redirectIsLoopback
    ? `<p class="danger"><strong>Access will be sent to a program on this computer.</strong> Any local program can claim to be ${name}. Continue only if you just started connecting from that program.</p>`
    : "";
  const writeBox = writeNote(cfg);
  return `<h1>Allow ${name} to read your vault?</h1>
<p class="warn"><strong>Only approve if you clicked "connect" in this app yourself, just now.</strong> Someone can send you a link that looks exactly like this page; approving it would give <em>their</em> account access to your notes.</p>
<p>${origin}</p>
<p>Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>If you approve, you will sign in with GitHub next. Only the GitHub accounts this server allows can finish.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
${writeBox}
<p><button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button></p>
</form>
<p class="muted">Client ID: <code>${escapeHtml(details.clientId)}</code></p>`;
}

function redirectOrigin(uri: string): string | null {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

function libraryError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return errorPage("Authorization failed", error.description || "This sign-in link expired or was already used. Start again from the app.", 400);
  }
  if (error instanceof CimdFetchError) {
    return errorPage("App could not be verified", "The app's metadata document could not be fetched or is invalid.", 400);
  }
  throw error;
}

export async function handleAuthorize(request: Request, env: Env, log: Logger = consoleLogger): Promise<Response> {
  const cfg = loadConfig(env);
  const oauth = env.OAUTH_PROVIDER as OAuthHelpers;
  try {
    if (request.method === "GET") return await showConsent(request, cfg, oauth, env.OAUTH_KV);
    if (request.method === "POST") return await submitConsent(request, cfg, oauth, log, env.OAUTH_KV);
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    return libraryError(error);
  }
}

async function showConsent(request: Request, base: Config, oauth: OAuthHelpers, kv: KVNamespace): Promise<Response> {
  const clientId = new URL(request.url).searchParams.get("client_id");
  const cfg = await attachManualClients(base, kv, clientId);
  // Before the library touches KV (final review H1).
  const decision = checkClient(clientId, cfg);
  if (!decision.allowed) return clientRefusedPage(decision);

  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest); // a failed lookup leaves nothing in KV
  const consent = await oauth.beginConsent(authRequest); // consent is never remembered (v18)
  const formTargets = ["'self'", "https://github.com"];
  const ro = redirectOrigin(details.redirectUri);
  if (ro) formTargets.push(ro); // the Deny redirect goes back to the app
  const headers = mergeHeaders(consent.headers, securityHeaders(formTargets, { isolateOpener: false }));
  return htmlResponse(`Authorize ${details.clientName}`, consentPage(details, consent.handle, cfg, decision), 200, headers);
}

async function submitConsent(request: Request, base: Config, oauth: OAuthHelpers, log: Logger, kv: KVNamespace): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  // Scopes are decided here, not by the client: always vault:read only.
  // Write is not a scope any more (design 附錄 C.4): it lives in perm:conn.
  const approvedProbe = await oauth.approveConsent(request, handle, { scope: [SCOPE_READ] });
  const authRequest = approvedProbe.request;
  const cfg = await attachManualClients(base, kv, authRequest.clientId);
  const decision = checkClient(authRequest.clientId, cfg);
  if (!decision.allowed) return clientRefusedPage(decision);
  authRequest.scope = [SCOPE_READ];

  const details = await oauth.describeConsent(authRequest);
  const verifier = randomToken(48);
  const data: UpstreamData = {
    verifier,
    clientName: sanitizeOneLine(details.clientName, 64),
    // A name the owner typed on /admin counts as verified: the owner vouched for it.
    nameVerified: Boolean(details.clientDomain) || decision.kind === "manual",
  };
  const { state, headers } = await oauth.beginUpstream(authRequest, { data, headers: approvedProbe.headers });
  const redirectUri = new URL(CALLBACK_PATH, request.url).toString();
  headers.set(
    "Location",
    await githubAuthorizeUrl({ clientId: cfg.githubClientId, redirectUri, state, verifier }),
  );
  headers.set("Cache-Control", "no-store");
  log({ event: "consent_approved", client: authRequest.clientId, result: "read" });
  return new Response(null, { status: 302, headers });
}

export async function handleCallback(
  request: Request,
  env: Env,
  log: Logger = consoleLogger,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const cfg = loadConfig(env);
  const oauth = env.OAUTH_PROVIDER as OAuthHelpers;
  let resumed;
  try {
    resumed = await oauth.finishUpstream<UpstreamData>(request);
  } catch (error) {
    return libraryError(error);
  }
  const { request: original, data, headers } = resumed;
  const url = new URL(request.url);
  if (url.searchParams.get("error")) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const code = url.searchParams.get("code");
  if (!code) return errorPage("Sign-in failed", "GitHub did not return a code.", 400);

  // Config may have changed since the consent page (an app removed on /admin, a domain dropped).
  const decision = checkClient(original.clientId, await attachManualClients(cfg, env.OAUTH_KV, original.clientId));
  if (!decision.allowed) return clientRefusedPage(decision);

  let userId: string;
  try {
    userId = await githubUserIdFromCode(
      {
        clientId: cfg.githubClientId,
        clientSecret: cfg.githubClientSecret,
        code,
        redirectUri: new URL(CALLBACK_PATH, request.url).toString(),
        verifier: data.verifier,
      },
      fetcher,
    );
  } catch (error) {
    if (error instanceof GitHubLoginError) return errorPage("Sign-in failed", error.message, 502);
    throw error;
  }

  if (!cfg.allowedUserIds.has(userId)) {
    // Refused at the callback, before any grant is written (T1).
    log({ event: "login_refused", user: userId, client: original.clientId, result: "not_allowlisted" });
    return errorPage("Not allowed", "This GitHub account is not allowed to use this server.", 403);
  }

  const connectionId = newConnectionId();
  const props: GrantProps = {
    userId,
    clientId: original.clientId,
    clientName: data.clientName,
    nameVerified: data.nameVerified,
    connectionId,
  };
  const metadata: GrantMetadata = { clientName: data.clientName, nameVerified: data.nameVerified, connectionId };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId,
    metadata,
    scope: [SCOPE_READ],
    props,
  });
  log({ event: "grant_created", user: userId, client: original.clientId, result: "read" });

  // Pending write request + one-time pairing code (design 附錄 C.6).
  let pairingCode: string | null = null;
  let pendingFailed = false;
  if (cfg.enableWrites && cfg.enableMcpAdmin) {
    try {
      const settings = await getSettings(env.OAUTH_KV);
      if (shouldCreatePending(cfg, settings, original.clientId)) {
        const now = Date.now();
        const plain = newPairingCode();
        const rec: ConnectionRecord = {
          v: 1,
          connectionId,
          userId,
          clientId: original.clientId,
          clientName: data.clientName,
          nameVerified: data.nameVerified,
          createdAt: now,
          updatedAt: now,
          write: false,
          admin: false,
          adminRevoked: false,
          pendingWrite: { codeHash: await hashCode(cfg.githubClientSecret, connectionId, plain), createdAt: now, expiresAt: now + PENDING_TTL_MS, failures: 0 },
        };
        await putConnection(env.OAUTH_KV, rec, now);
        pairingCode = plain;
        if (cfg.githubToken && cfg.vaultRepo) {
          // Best effort: a sign-in must not fail because GitHub is slow.
          await appendAudit(new GitHubStorage(cfg.githubToken, cfg.vaultRepo, fetcher), {
            action: "write_requested",
            via: "sign-in",
            userId,
            targetConnection: connectionId,
            targetClient: original.clientId,
            targetName: data.clientName,
          }).catch(() => {});
        }
      }
    } catch {
      pendingFailed = true; // e.g. KV daily write limit: the connection stays read-only
    }
  }
  headers.set("Cache-Control", "no-store");
  if (pairingCode === null && !pendingFailed) {
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  }
  return connectedPage(redirectTo, data.clientName, data.nameVerified, connectionId, pairingCode, headers);
}

/**
 * Shown once, after the allowlisted owner signed in, before returning to the
 * app. The code exists only here and as an HMAC in KV.
 */
function connectedPage(redirectTo: string, clientName: string, nameVerified: boolean, connectionId: string, code: string | null, libHeaders: Headers): Response {
  const name = escapeHtml(clientName || "this app") + (nameVerified ? "" : " <span class=muted>(unverified name)</span>");
  const body = code
    ? `<h1>Connected: ${name} (read-only)</h1>
<p>To let this connection <strong>write</strong>, tell your admin AI (for example Claude Code):</p>
<p style="font-size:1.6rem;letter-spacing:.15rem"><strong><code>${escapeHtml(formatCode(code))}</code></strong></p>
<p>Say something like: <em>"Approve write access for ${escapeHtml(clientName)} with code ${escapeHtml(formatCode(code))}."</em></p>
<p class="warn"><strong>Only do this if you started this connection yourself, just now.</strong> Never paste this code into a note, a web page or a chat with anyone else. The code works once, for this connection only, and expires in 24 hours. Five wrong tries void it.</p>
<p class="muted">Connection ID: <code>${escapeHtml(connectionId)}</code>. If you do not want writes, just continue: it stays read-only.</p>
<p><a href="${escapeHtml(redirectTo)}"><strong>Continue to the app →</strong></a> (do this within a few minutes)</p>`
    : `<h1>Connected: ${name} (read-only)</h1>
<p>A write request could not be created right now. You can allow writes for this connection on <code>/admin</code>.</p>
<p><a href="${escapeHtml(redirectTo)}"><strong>Continue to the app →</strong></a></p>`;
  const out = securityHeaders(["'none'"], { isolateOpener: false });
  for (const c of libHeaders.getSetCookie()) out.append("Set-Cookie", c);
  return htmlResponse("Connected", body, 200, out);
}
