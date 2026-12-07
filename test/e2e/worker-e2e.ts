/**
 * TEST-ONLY Worker entry for local end-to-end runs (`wrangler dev -c test/e2e/wrangler.e2e.jsonc`).
 *
 * It wraps the real Worker (src/index.ts, unchanged) and rewrites outbound
 * requests for github.com / api.github.com and the fake CIMD hosts to a
 * local fake server (test/e2e/fake-github.mjs). Production never loads this
 * file: wrangler.jsonc's `main` is src/index.ts, and this module refuses to
 * patch anything unless E2E_FAKE_UPSTREAM is an http://127.0.0.1 URL AND the
 * request itself arrived on localhost.
 */
import worker from "../../src/index";
import type { Env } from "../../src/config";

interface E2EEnv extends Env {
  E2E_FAKE_UPSTREAM?: string;
  E2E_FAKE_HOSTS?: string;
}

const realFetch = globalThis.fetch.bind(globalThis);
let patched = false;

function patch(upstream: string, hosts: Set<string>) {
  if (patched) return;
  patched = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    if (!hosts.has(url.hostname)) return realFetch(req);
    const target = new URL(url.pathname + url.search, upstream);
    const headers = new Headers(req.headers);
    headers.set("x-e2e-host", url.hostname);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    return realFetch(target.toString(), { method: req.method, headers, body, redirect: "manual" });
  }) as typeof fetch;
}

export default {
  async fetch(request: Request, env: E2EEnv, ctx: ExecutionContext): Promise<Response> {
    const up = env.E2E_FAKE_UPSTREAM ?? "";
    const host = new URL(request.url).hostname;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(up) || (host !== "localhost" && host !== "127.0.0.1")) {
      return new Response("e2e entry: refusing to run outside localhost", { status: 500 });
    }
    // Baseline for local CPU profiling: same wrapper + dev proxy, no Worker code.
    if (new URL(request.url).pathname === "/__e2e/noop") return new Response("ok");
    patch(up, new Set((env.E2E_FAKE_HOSTS ?? "github.com,api.github.com").split(",").map((s) => s.trim())));
    const u = new URL(request.url);
    if (u.pathname === "/authorize" && request.method === "GET") {
      // Evidence of what a real client sends (no secrets: PKCE challenge/state redacted).
      const q = Object.fromEntries(u.searchParams);
      for (const k of ["code_challenge", "state"]) if (q[k]) q[k] = `<${q[k].length} chars>`;
      console.log(`[e2e] authorize-request ${JSON.stringify(q)} ua=${request.headers.get("user-agent") ?? ""}`);
    }
    if ((u.pathname === "/oauth/token" || u.pathname === "/oauth/register") && request.method === "POST") {
      const body = await request.clone().text();
      const keys = request.headers.get("content-type")?.includes("json") ? Object.keys(JSON.parse(body || "{}")) : [...new URLSearchParams(body).keys()];
      const cid = new URLSearchParams(body).get("client_id");
      console.log(`[e2e] ${u.pathname} fields=${keys.join(",")} client_id=${cid ?? "-"} auth=${request.headers.has("authorization") ? "yes" : "no"} ua=${request.headers.get("user-agent") ?? ""}`);
    }
    const t0 = Date.now();
    const res = await worker.fetch(request, env, ctx);
    // Wall time (includes fake-upstream I/O); see self-test report for CPU method.
    console.log(`[e2e] ${request.method} ${new URL(request.url).pathname} -> ${res.status} wall=${Date.now() - t0}ms`);
    return res;
  },
} satisfies ExportedHandler<E2EEnv>;
