// TEST-ONLY helpers for the e2e driver: a tiny "browser" (cookie jar, manual redirects,
// form posts) and an OAuthClientProvider for the official MCP SDK v2 client using CIMD.
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";

export const SERVER = process.env.E2E_SERVER ?? "http://127.0.0.1:8788";
export const FAKE = process.env.E2E_FAKE ?? "http://127.0.0.1:9787";
export const REDIRECT = `http://127.0.0.1:${process.env.E2E_REDIRECT_PORT ?? 53682}/callback`;
const FAKE_HOSTS = new Set(["github.com", "api.github.com", "client.test", "evil.test"]); // claude.ai is NOT faked for the browser

export class Browser {
  jar = new Map(); // name -> value (single origin under test)
  trace = [];
  async go(url, init = {}) {
    let u = new URL(url);
    const headers = new Headers(init.headers);
    if (FAKE_HOSTS.has(u.hostname)) {
      headers.set("x-e2e-host", u.hostname);
      u = new URL(u.pathname + u.search, FAKE);
    } else if (this.jar.size) {
      headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await fetch(u, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      const name = kv.slice(0, i).trim();
      const value = kv.slice(i + 1);
      if (/max-age=0/i.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    this.trace.push(`${init.method ?? "GET"} ${url} -> ${res.status}`);
    return res;
  }
  async post(url, form) {
    return this.go(url, {
      method: "POST",
      body: new URLSearchParams(form),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin, "sec-fetch-site": "same-origin" },
    });
  }
}

export const hidden = (html, name) => { const v = html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1]; return v === undefined ? undefined : unescape(v); };
export const unescape = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/**
 * Drives the human part: consent page -> Approve -> fake GitHub login -> /callback.
 * Returns { consentHtml, connectedHtml, pairingCode, connectionId, callbackParams }.
 */
export async function humanApprove(authUrl, { user = 1001, browser = new Browser() } = {}) {
  const out = { steps: [] };
  let res = await browser.go(authUrl.toString());
  out.consentStatus = res.status;
  out.consentHtml = await res.text();
  out.consentHeaders = Object.fromEntries(res.headers);
  if (res.status !== 200) return out;
  const handle = hidden(out.consentHtml, "handle");
  res = await browser.post(`${SERVER}/authorize`, { handle, decision: "approve" });
  out.approveStatus = res.status;
  let loc = res.headers.get("location");
  if (!loc) { out.approveBody = await res.text(); return out; }
  const gh = new URL(loc);
  out.githubAuthorize = gh.toString();
  gh.searchParams.set("e2e_user", String(user)); // fake GitHub: which account "signs in"
  res = await browser.go(gh.toString());
  loc = res.headers.get("location");
  res = await browser.go(loc);
  out.callbackStatus = res.status;
  if (res.status === 302) {
    loc = res.headers.get("location");
  } else {
    out.connectedHtml = await res.text();
    out.pairingCode = out.connectedHtml.match(/<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/)?.[1] ?? null;
    out.connectionId = out.connectedHtml.match(/Connection ID: <code>(c_[A-Za-z0-9_-]+)<\/code>/)?.[1] ?? null;
    loc = out.connectedHtml.match(/<a href="([^"]+)"><strong>Continue/)?.[1];
    loc = loc ? unescape(loc) : null;
  }
  if (loc && loc.startsWith(REDIRECT)) out.callbackParams = new URL(loc).searchParams;
  out.browser = browser;
  return out;
}

export class CimdProvider {
  constructor(clientMetadataUrl, name) {
    this.clientMetadataUrl = clientMetadataUrl;
    this.name = name;
    this._info = undefined;
    this._tokens = undefined;
    this._verifier = undefined;
    this.lastAuthUrl = undefined;
  }
  get redirectUrl() { return REDIRECT; }
  get clientMetadata() {
    return { client_name: this.name, redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return this._info; }
  saveClientInformation(i) { this._info = i; }
  tokens() { return this._tokens; }
  saveTokens(t) { this._tokens = t; }
  redirectToAuthorization(url) { this.lastAuthUrl = url; }
  saveCodeVerifier(v) { this._verifier = v; }
  codeVerifier() { return this._verifier; }
}

/** Full OAuth connect with the real SDK client. Returns { client, transport, provider, human }. */
export async function connect(metadataUrl, name, opts = {}) {
  const provider = new CimdProvider(metadataUrl, name);
  const mk = () => new StreamableHTTPClientTransport(new URL(`${SERVER}/mcp`), { authProvider: provider });
  let transport = mk();
  let client = new Client({ name, version: "0.0.1" });
  try {
    await client.connect(transport);
    return { client, transport, provider };
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
  }
  const human = await humanApprove(provider.lastAuthUrl, opts);
  if (!human.callbackParams) return { provider, human };
  await transport.finishAuth(human.callbackParams);
  transport = mk();
  client = new Client({ name, version: "0.0.1" });
  await client.connect(transport);
  return { client, transport, provider, human };
}

export async function call(client, name, args = {}) {
  try {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.map((c) => c.text ?? "").join("") ?? "";
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { isError: Boolean(r.isError), text, json, structured: r.structuredContent };
  } catch (e) {
    return { isError: true, thrown: String(e?.message ?? e) };
  }
}

export const fakeLog = async () => (await fetch(`${FAKE}/_e2e/log`)).json();
export const fakeState = async () => (await fetch(`${FAKE}/_e2e/state`)).json();
export const fakeCtl = async (path, body) => (await fetch(`${FAKE}/_e2e/${path}`, { method: "POST", body: JSON.stringify(body ?? {}) })).json();
