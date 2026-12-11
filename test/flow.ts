import { createExecutionContext, env as baseEnv, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import type { Env } from "../src/config";
import worker from "../src/index";
import { s256 } from "../src/auth/github-login";
import { utf8ToBase64 } from "../src/github/storage";
import { getConnection, putConnection, type ConnectionRecord } from "../src/perm/store";
import { TEST_CLIENT } from "./helpers";

export const BASE = "https://vault.example.workers.dev";
export const APP_REDIRECT = "https://app.example/callback";
/** A second app: plays Claude Code (the bootstrap admin) in admin tests. */
export const ADMIN_CLIENT = "https://admin.example/oauth/client.json";
export const OTHER_CLIENT = "https://other.example/oauth/client.json";
export const REDIRECTS: Record<string, string> = {
  [TEST_CLIENT]: APP_REDIRECT,
  [ADMIN_CLIENT]: "https://admin.example/callback",
  [OTHER_CLIENT]: "https://other.example/callback",
};
/** Env for admin tests: MCP admin on, ADMIN_CLIENT is the bootstrap admin, no WRITE_CLIENTS ceiling. */
export const ADMIN_ENV = {
  ENABLE_MCP_ADMIN: "true",
  BOOTSTRAP_ADMIN_CLIENTS: ADMIN_CLIENT,
  ALLOWED_CLIENT_DOMAINS: "app.example,admin.example,other.example",
  WRITE_CLIENTS: "",
};

export interface KvCounter {
  put: number;
  delete: number;
  get: number;
  list: number;
}

export function countingKv(kv: KVNamespace, counter: KvCounter): KVNamespace {
  return new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (typeof prop === "string" && prop in counter) counter[prop as keyof KvCounter]++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

export function newCounter(): KvCounter {
  return { put: 0, delete: 0, get: 0, list: 0 };
}

export function makeEnv(counter: KvCounter, overrides: Partial<Env> = {}): Env {
  return { ...(baseEnv as unknown as Env), OAUTH_KV: countingKv((baseEnv as unknown as Env).OAUTH_KV, counter), ...overrides };
}

export async function call(request: Request, env: Env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export class Jar {
  cookies = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const idx = pair!.indexOf("=");
      const name = pair!.slice(0, idx);
      const value = pair!.slice(idx + 1);
      if (/Max-Age=0/i.test(c) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export interface FakeGitHub {
  userId: number;
  clientName: string;
  /** Make PUTs to the audit folder fail (GitHub down / read-only token). */
  failAudit?: boolean;
  /** Current content of audit files, by path. */
  audit: Map<string, string>;
  puts: Array<{ url: string; body: Record<string, unknown> }>;
  fetchCalls: string[];
  commits: unknown[];
}

/** Stub global fetch: the app's CIMD document, GitHub OAuth, and a tiny GitHub REST API. */
export function stubNetwork(gh: FakeGitHub) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    gh.fetchCalls.push(`${req.method} ${url.origin}${url.pathname}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    if (url.href in REDIRECTS) {
      return json({
        client_id: url.href,
        client_name: url.href === TEST_CLIENT ? gh.clientName : url.href === ADMIN_CLIENT ? "Admin CLI" : "Other App",
        redirect_uris: [REDIRECTS[url.href]],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    if (url.href === "https://github.com/login/oauth/access_token") return json({ access_token: "upstream-test-token", token_type: "bearer" });
    if (url.href === "https://api.github.com/user") return json({ id: gh.userId, login: "tester" });
    const auditPrefix = "/repos/octo/test-vault/contents/.mcp-audit/";
    if (url.pathname.startsWith(auditPrefix)) {
      const path = decodeURIComponent(url.pathname.slice("/repos/octo/test-vault/contents/".length));
      if (req.method === "GET") {
        const content = gh.audit.get(path);
        if (content === undefined) return new Response("not found", { status: 404 });
        return json({ type: "file", path, sha: "a".repeat(40), size: content.length, encoding: "base64", content: utf8ToBase64(content) });
      }
      if (gh.failAudit) return json({ message: "boom" }, 500);
      const body = JSON.parse(await req.text());
      gh.puts.push({ url: url.pathname, body });
      gh.audit.set(path, new TextDecoder().decode(Uint8Array.from(atob(String(body.content)), (c) => c.charCodeAt(0))));
      return json({ content: { sha: "a".repeat(40) }, commit: { sha: "4".repeat(40) } }, body.sha ? 200 : 201);
    }
    if (url.pathname.startsWith("/repos/octo/test-vault/contents/") && req.method === "PUT") {
      const body = JSON.parse(await req.text());
      gh.puts.push({ url: url.pathname, body });
      return json({ content: { sha: "1".repeat(40) }, commit: { sha: "2".repeat(40), html_url: "https://github.com/octo/test-vault/commit/2" } }, 201);
    }
    if (url.pathname === "/repos/octo/test-vault/contents/notes/a.md") {
      return json({ type: "file", path: "notes/a.md", sha: "3".repeat(40), size: 5, encoding: "base64", content: utf8ToBase64("hello") });
    }
    if (url.pathname === "/repos/octo/test-vault/commits") return json(gh.commits);
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

export function fakeGitHub(o: Partial<FakeGitHub> = {}): FakeGitHub {
  return { userId: 1001, clientName: "Example App", puts: [], fetchCalls: [], commits: [], audit: new Map(), ...o };
}

export function authorizeUrl(challenge: string, clientId = TEST_CLIENT, redirectUri?: string): string {
  const u = new URL("/authorize", BASE);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri ?? REDIRECTS[clientId] ?? APP_REDIRECT);
  u.searchParams.set("state", "client-state-123");
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("scope", "vault:read");
  u.searchParams.set("resource", `${BASE}/mcp`);
  return u.toString();
}

export interface FlowResult {
  consentHtml: string;
  consentHeaders: Headers;
  accessToken?: string;
  refreshToken?: string;
  callbackStatus: number;
  /** The page shown after sign-in when a write request was created. */
  connectedHtml?: string;
  pairingCode?: string;
  connectionId?: string;
  kvDuring: { consent: KvCounter; approve: KvCounter; callback: KvCounter; token: KvCounter };
}

/** Run the full browser + client flow. Returns the access token when it succeeds. */
export async function runFlow(opts: {
  allowWrite: boolean;
  envOverrides?: Partial<Env>;
  clientId?: string;
  /** For apps added by hand: their redirect URI and secret (sent as HTTP Basic). */
  redirectUri?: string;
  clientSecret?: string;
}): Promise<FlowResult> {
  const clientId = opts.clientId ?? TEST_CLIENT;
  const redirectUri = opts.redirectUri ?? REDIRECTS[clientId] ?? APP_REDIRECT;
  const jar = new Jar();
  const verifier = "v".repeat(20) + crypto.randomUUID() + crypto.randomUUID();
  const challenge = await s256(verifier);

  const c1 = newCounter();
  const consent = await call(new Request(authorizeUrl(challenge, clientId, redirectUri)), makeEnv(c1, opts.envOverrides));
  jar.take(consent);
  const consentHtml = await consent.text();
  if (consent.status !== 200) throw new Error(`consent ${consent.status}: ${consentHtml}`);
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1]!;

  const form = new URLSearchParams({ handle: decodeHtml(handle), decision: "approve" });
  const c2 = newCounter();
  const approve = await call(
    new Request(`${BASE}/authorize`, {
      method: "POST",
      body: form,
      headers: { Cookie: jar.header(), "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    }),
    makeEnv(c2, opts.envOverrides),
  );
  jar.take(approve);
  if (approve.status !== 302) throw new Error(`approve ${approve.status}: ${await approve.text()}`);
  const gh = new URL(approve.headers.get("Location")!);
  if (gh.origin !== "https://github.com") throw new Error(`unexpected redirect ${gh}`);
  const state = gh.searchParams.get("state")!;

  const c3 = newCounter();
  const cb = await call(
    new Request(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(state)}`, { headers: { Cookie: jar.header() } }),
    makeEnv(c3, opts.envOverrides),
  );
  jar.take(cb);
  const result: FlowResult = {
    consentHtml,
    consentHeaders: consent.headers,
    callbackStatus: cb.status,
    kvDuring: { consent: c1, approve: c2, callback: c3, token: newCounter() },
  };
  let location: string;
  if (cb.status === 200) {
    // v28: "connected" page with the pairing code and a Continue link.
    const html = await cb.text();
    result.connectedHtml = html;
    result.pairingCode = /<code>([2-9A-Z]{4}-[2-9A-Z]{4})<\/code>/.exec(html)?.[1];
    result.connectionId = /Connection ID: <code>(c_[A-Za-z0-9_-]{16})<\/code>/.exec(html)?.[1];
    location = decodeHtml(/<a href="([^"]+)"><strong>Continue/.exec(html)![1]!);
  } else if (cb.status === 302) {
    location = cb.headers.get("Location")!;
  } else {
    return result;
  }
  const back = new URL(location);
  const code = back.searchParams.get("code")!;

  const tokenRes = await call(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...(opts.clientSecret ? { Authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(opts.clientSecret)}`)}` } : {}),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        ...(opts.clientSecret ? {} : { client_id: clientId }),
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
    makeEnv(result.kvDuring.token, opts.envOverrides),
  );
  const tokenJson = (await tokenRes.json()) as { access_token?: string; refresh_token?: string };
  if (!tokenJson.access_token) throw new Error(`token ${tokenRes.status}: ${JSON.stringify(tokenJson)}`);
  result.accessToken = tokenJson.access_token;
  result.refreshToken = tokenJson.refresh_token;
  result.connectionId ??= await connectionIdOf(tokenJson.access_token);
  if (opts.allowWrite) await setWrite(result.connectionId!, true, "1001", clientId);
  return result;
}

/** Connection ID of a token's grant (token format userId:grantId:secret, library 1.4.0). */
export async function connectionIdOf(token: string): Promise<string> {
  const [userId, grantId] = token.split(":");
  const grant = await (baseEnv as unknown as Env).OAUTH_KV.get<{ metadata?: { connectionId?: string } }>(`grant:${userId}:${grantId}`, { type: "json" });
  return grant!.metadata!.connectionId!;
}

/** Test shortcut standing in for an approval (/admin "Allow writes"). */
export async function setWrite(connectionId: string, write: boolean, userId = "1001", clientId?: string): Promise<void> {
  const kv = (baseEnv as unknown as Env).OAUTH_KV;
  const now = Date.now();
  const existing = await getConnection(kv, connectionId);
  const rec: ConnectionRecord = existing ?? {
    v: 1,
    connectionId,
    userId,
    clientId: clientId ?? TEST_CLIENT,
    clientName: "Example App",
    nameVerified: true,
    createdAt: now,
    updatedAt: now,
    write: false,
    admin: false,
    adminRevoked: false,
  };
  rec.write = write;
  await putConnection(kv, rec, now);
}

function decodeHtml(s: string): string {
  return s.replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)));
}

let rpcId = 0;
export async function mcp(token: string, method: string, params: Record<string, unknown> = {}, envOverrides: Partial<Env> = {}, counter: KvCounter = newCounter()) {
  const res = await call(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Host: new URL(BASE).host,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
    makeEnv(counter, envOverrides),
  );
  const text = await res.text();
  let body: unknown = null;
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    body = data.length ? JSON.parse(data[data.length - 1]!) : null;
  } else if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body: body as { result?: any; error?: any } };
}

export const INIT = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "test-client", version: "0.0.0" },
};
