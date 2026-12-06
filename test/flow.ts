import { createExecutionContext, env as baseEnv, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import type { Env } from "../src/config";
import worker from "../src/index";
import { s256 } from "../src/auth/github-login";
import { utf8ToBase64 } from "../src/github/storage";
import { TEST_CLIENT } from "./helpers";

export const BASE = "https://vault.example.workers.dev";
export const APP_REDIRECT = "https://app.example/callback";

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
    if (url.href === TEST_CLIENT) {
      return json({
        client_id: TEST_CLIENT,
        client_name: gh.clientName,
        redirect_uris: [APP_REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    if (url.href === "https://github.com/login/oauth/access_token") return json({ access_token: "upstream-test-token", token_type: "bearer" });
    if (url.href === "https://api.github.com/user") return json({ id: gh.userId, login: "tester" });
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
  return { userId: 1001, clientName: "Example App", puts: [], fetchCalls: [], commits: [], ...o };
}

export function authorizeUrl(challenge: string, clientId = TEST_CLIENT): string {
  const u = new URL("/authorize", BASE);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", APP_REDIRECT);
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
  kvDuring: { consent: KvCounter; approve: KvCounter; callback: KvCounter; token: KvCounter };
}

/** Run the full browser + client flow. Returns the access token when it succeeds. */
export async function runFlow(opts: { allowWrite: boolean; envOverrides?: Partial<Env> }): Promise<FlowResult> {
  const jar = new Jar();
  const verifier = "v".repeat(20) + crypto.randomUUID() + crypto.randomUUID();
  const challenge = await s256(verifier);

  const c1 = newCounter();
  const consent = await call(new Request(authorizeUrl(challenge)), makeEnv(c1, opts.envOverrides));
  jar.take(consent);
  const consentHtml = await consent.text();
  if (consent.status !== 200) throw new Error(`consent ${consent.status}: ${consentHtml}`);
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1]!;

  const form = new URLSearchParams({ handle: decodeHtml(handle), decision: "approve" });
  if (opts.allowWrite) form.set("allow_write", "yes");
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
  if (cb.status !== 302) return result;
  const back = new URL(cb.headers.get("Location")!);
  const code = back.searchParams.get("code")!;

  const tokenRes = await call(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: APP_REDIRECT,
        client_id: TEST_CLIENT,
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
  return result;
}

function decodeHtml(s: string): string {
  return s.replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)));
}

let rpcId = 0;
export async function mcp(token: string, method: string, params: Record<string, unknown> = {}, envOverrides: Partial<Env> = {}) {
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
    makeEnv(newCounter(), envOverrides),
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
