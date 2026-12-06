import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { loadConfig, SCOPE_READ, SCOPE_WRITE, type Config, type Env } from "../config";
import { errorPage, escapeHtml, htmlResponse, mergeHeaders, securityHeaders } from "../html";
import { consoleLogger, type Logger } from "../log";
import { sanitizeOneLine } from "../vault/provenance";
import { githubAuthorizeUrl, githubUserIdFromCode, GitHubLoginError, randomToken } from "./github-login";
import { canOfferWrite, checkClient, type ClientDecision, type GrantMetadata, type GrantProps } from "./policy";

/**
 * /authorize and /callback. Order (audit A1): our client allowlist check
 * (no KV) → library parse → consent page (every time, never remembered) →
 * GitHub sign-in → numeric user ID allowlist → grant.
 */

export const CALLBACK_PATH = "/callback";

interface UpstreamData {
  verifier: string;
  write: boolean;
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

function consentPage(details: ConsentDescription, handle: string, offerWrite: boolean): string {
  const name = escapeHtml(sanitizeOneLine(details.clientName, 80) || details.clientId);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong> (verified domain).`
    : `This app registered itself. <strong>Its name is not verified.</strong>`;
  const loopback = details.redirectIsLoopback
    ? `<p class="danger"><strong>Access will be sent to a program on this computer.</strong> Any local program can claim to be ${name}. Continue only if you just started connecting from that program.</p>`
    : "";
  const writeBox = offerWrite
    ? `<p><label><input type="checkbox" name="allow_write" value="yes"> <strong>Allow writes</strong> (add notes to <code>inbox/</code>, edit existing notes in <code>notes/</code>). Leave unticked for read-only.</label></p>`
    : `<p class="muted">This connection will be <strong>read-only</strong>.</p>`;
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
    if (request.method === "GET") return await showConsent(request, cfg, oauth);
    if (request.method === "POST") return await submitConsent(request, cfg, oauth, log);
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    return libraryError(error);
  }
}

async function showConsent(request: Request, cfg: Config, oauth: OAuthHelpers): Promise<Response> {
  const clientId = new URL(request.url).searchParams.get("client_id");
  // Before the library touches KV (final review H1).
  const decision = checkClient(clientId, cfg);
  if (!decision.allowed) return clientRefusedPage(decision);

  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest); // a failed lookup leaves nothing in KV
  const consent = await oauth.beginConsent(authRequest); // consent is never remembered (v18)
  const offerWrite = canOfferWrite(authRequest.clientId, cfg);
  const formTargets = ["'self'", "https://github.com"];
  const ro = redirectOrigin(details.redirectUri);
  if (ro) formTargets.push(ro); // the Deny redirect goes back to the app
  const headers = mergeHeaders(consent.headers, securityHeaders(formTargets));
  return htmlResponse(`Authorize ${details.clientName}`, consentPage(details, consent.handle, offerWrite), 200, headers);
}

async function submitConsent(request: Request, cfg: Config, oauth: OAuthHelpers, log: Logger): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const wantsWrite = form.get("allow_write") === "yes";
  // Scopes are decided here, not by the client: read always, write only when
  // offered AND ticked.
  const approvedProbe = await oauth.approveConsent(request, handle, {
    scope: [SCOPE_READ, ...(wantsWrite ? [SCOPE_WRITE] : [])],
  });
  const authRequest = approvedProbe.request;
  const decision = checkClient(authRequest.clientId, cfg);
  if (!decision.allowed) return clientRefusedPage(decision);
  const write = wantsWrite && canOfferWrite(authRequest.clientId, cfg);
  if (!write) authRequest.scope = authRequest.scope.filter((s) => s !== SCOPE_WRITE);

  const details = await oauth.describeConsent(authRequest);
  const verifier = randomToken(48);
  const data: UpstreamData = {
    verifier,
    write,
    clientName: sanitizeOneLine(details.clientName, 64),
    nameVerified: Boolean(details.clientDomain),
  };
  const { state, headers } = await oauth.beginUpstream(authRequest, { data, headers: approvedProbe.headers });
  const redirectUri = new URL(CALLBACK_PATH, request.url).toString();
  headers.set(
    "Location",
    await githubAuthorizeUrl({ clientId: cfg.githubClientId, redirectUri, state, verifier }),
  );
  headers.set("Cache-Control", "no-store");
  log({ event: "consent_approved", client: authRequest.clientId, result: write ? "read_write" : "read" });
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

  // Config may have changed since the consent page.
  const decision = checkClient(original.clientId, cfg);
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

  const write = data.write && canOfferWrite(original.clientId, cfg);
  const scope = write ? original.scope : original.scope.filter((s) => s !== SCOPE_WRITE);
  if (!scope.includes(SCOPE_READ)) scope.push(SCOPE_READ);
  const props: GrantProps = {
    userId,
    clientId: original.clientId,
    clientName: data.clientName,
    nameVerified: data.nameVerified,
    write,
  };
  const metadata: GrantMetadata = { clientName: data.clientName, nameVerified: data.nameVerified, write };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId,
    metadata,
    scope,
    props,
  });
  log({ event: "grant_created", user: userId, client: original.clientId, result: write ? "read_write" : "read" });
  headers.set("Location", redirectTo);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}
