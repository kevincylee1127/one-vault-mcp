// TEST-ONLY: second CPU method. Runs the *deployable bundle* (wrangler deploy --dry-run output)
// in Node 22 (same V8 engine family as workerd) with an in-memory KV and an in-process fake
// GitHub, and measures process.cpuUsage() per request. Upstream mock work is included (small).
// Usage: node --import ./stub-register.mjs bench-node.mjs /path/to/dist/index.js
import { createHash, randomBytes } from "node:crypto";
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true, nodejs_compat: true } };
const worker = (await import(process.argv[2])).default;

class KV {
  m = new Map();
  async get(k, o) { const e = this.m.get(k); if (!e || (e.exp && e.exp < Date.now())) return null; const t = typeof o === "string" ? o : o?.type; return t === "json" ? JSON.parse(e.v) : e.v; }
  async getWithMetadata(k, o) { const v = await this.get(k, o); return { value: v, metadata: this.m.get(k)?.md ?? null }; }
  async put(k, v, o = {}) { this.m.set(k, { v: typeof v === "string" ? v : String(v), md: o.metadata, exp: o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : o.expiration ? o.expiration * 1000 : 0 }); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix = "", limit = 1000, cursor } = {}) { const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort(); const start = cursor ? Number(cursor) : 0; const page = keys.slice(start, start + limit); return { keys: page.map((name) => ({ name, metadata: this.m.get(name).md, expiration: this.m.get(name).exp ? Math.floor(this.m.get(name).exp / 1000) : undefined })), list_complete: start + limit >= keys.length, cursor: String(start + limit) }; }
}
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true, nodejs_compat: true } };
globalThis.caches = { open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => {} }) };

// ---- in-process fake upstream (same fixtures as fake-github.mjs, condensed)
const REPO = "kevin-test/vault";
const blobSha = (t) => createHash("sha1").update(`blob ${Buffer.byteLength(t)}\0`).update(t).digest("hex");
const files = new Map(Object.entries({
  "skills/_index.json": JSON.stringify({ version: 1, generated_at: "2026-12-07", skills: [{ name: "email-reply", description: "d", path: "skills/email-reply.md" }] }),
  "skills/email-reply.md": "---\nname: email-reply\n---\nx\n", "notes/ideas.md": "# Ideas\nbanana\n", "notes/work/todo.md": "# Todo\n", "inbox/README.md": "inbox\n",
}));
const codes = new Map(); const tokens = new Map();
const J = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json", ...h } });
globalThis.fetch = async (input, init = {}) => {
  const req = new Request(input, init); const u = new URL(req.url); const body = req.method === "GET" ? "" : await req.text();
  if (u.hostname === "client.test") return J({ client_id: `https://client.test${u.pathname}`, client_name: u.pathname.includes("admin") ? "Admin" : "Reader", redirect_uris: ["http://127.0.0.1:53682/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }, 200, { "cache-control": "max-age=60" });
  if (u.hostname === "github.com" && u.pathname === "/login/oauth/access_token") { const f = new URLSearchParams(body); const t = "gho_" + randomBytes(6).toString("hex"); tokens.set(t, codes.get(f.get("code")) ?? 1001); return J({ access_token: t }); }
  if (u.hostname !== "api.github.com") return new Response("no", { status: 404 });
  if (u.pathname === "/user") return J({ id: tokens.get(req.headers.get("authorization").slice(7)) });
  const P = `/repos/${REPO}`;
  if (u.pathname === P) return J({ default_branch: "main" });
  if (u.pathname === `${P}/git/trees/main`) return J({ tree: [...files.keys()].map((p) => ({ path: p, mode: "100644", type: "blob", sha: blobSha(files.get(p)) })), truncated: false });
  if (u.pathname === `${P}/commits`) return J([{ sha: "a".repeat(40), html_url: "https://github.com/x/commit/a", commit: { message: "m", author: { date: "2026-12-07T00:00:00Z" } } }]);
  if (u.pathname === "/search/code") return J({ items: [{ path: "notes/ideas.md", text_matches: [{ fragment: "banana" }] }] });
  const m = u.pathname.match(/\/contents\/(.+)$/);
  if (m) { const p = decodeURIComponent(m[1]);
    if (req.method === "GET") return files.has(p) ? J({ type: "file", encoding: "base64", path: p, sha: blobSha(files.get(p)), size: files.get(p).length, content: Buffer.from(files.get(p)).toString("base64") }) : J({ message: "Not Found" }, 404);
    const b = JSON.parse(body); const t = Buffer.from(b.content, "base64").toString(); const ex = files.has(p);
    if (ex && !b.sha) return J({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }, 422);
    if (ex && b.sha !== blobSha(files.get(p))) return J({ message: "does not match" }, 409);
    files.set(p, t); return J({ content: { sha: blobSha(t) }, commit: { sha: randomBytes(20).toString("hex"), html_url: "https://github.com/x/commit/b" } }, ex ? 200 : 201);
  }
  return J({ message: "nf" }, 404);
};

const env = { OAUTH_KV: new KV(), GITHUB_TOKEN: "github_pat_e2e_fake", VAULT_REPO: REPO, GITHUB_CLIENT_ID: "Ov23li_e2e_fake", GITHUB_CLIENT_SECRET: "e2e_fake_secret_not_real", ALLOWED_GITHUB_USER_IDS: "1001", ALLOWED_CLIENT_DOMAINS: "client.test", ENABLE_WRITES: "true", ENABLE_MCP_ADMIN: "true", BOOTSTRAP_ADMIN_CLIENTS: "https://client.test/oauth/admin.json" };
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
const S = "http://127.0.0.1:8788";
const jar = new Map();
async function go(url, init = {}) {
  const h = new Headers(init.headers); h.set("host", "127.0.0.1:8788"); if (jar.size) h.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
  const res = await worker.fetch(new Request(url, { ...init, headers: h, redirect: "manual" }), env, ctx);
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(";"); const i = kv.indexOf("="); const v = kv.slice(i + 1); if (/max-age=0/i.test(c) || !v) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), v); }
  return res;
}
const unesc = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
async function signIn(clientId) {
  const verifier = randomBytes(32).toString("base64url"); const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:53682/callback", code_challenge: challenge, code_challenge_method: "S256", scope: "vault:read", resource: `${S}/mcp` });
  let r = await go(`${S}/authorize?${q}`); const html = await r.text(); const handle = unesc(html.match(/name="handle" value="([^"]*)"/)[1]);
  r = await go(`${S}/authorize`, { method: "POST", body: new URLSearchParams({ handle, decision: "approve" }), headers: { "content-type": "application/x-www-form-urlencoded", origin: S } });
  const gh = new URL(r.headers.get("location")); const code = randomBytes(8).toString("hex"); codes.set(code, 1001);
  r = await go(`${S}/callback?code=${code}&state=${gh.searchParams.get("state")}`);
  let loc = r.headers.get("location"); let pair = null, conn = null;
  if (!loc) { const t = await r.text(); loc = unesc(t.match(/<a href="([^"]+)"><strong>Continue/)[1]); pair = t.match(/<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/)?.[1]; conn = t.match(/Connection ID: <code>(c_[^<]+)<\/code>/)?.[1]; }
  const ac = new URL(loc).searchParams.get("code");
  r = await go(`${S}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: ac, client_id: clientId, redirect_uri: "http://127.0.0.1:53682/callback", code_verifier: verifier, resource: `${S}/mcp` }) });
  return { ...(await r.json()), pair, conn };
}
let rpcId = 0;
const rpc = (tok, method, params = {}) => go(`${S}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) }).then((r) => r.text());
const tool = (tok, name, args = {}) => rpc(tok, "tools/call", { name, arguments: args });

const rows = [];
async function bench(label, n, fn) {
  for (let i = 0; i < 3; i++) await fn(-1 - i);
  const c0 = process.cpuUsage(); const t0 = performance.now();
  for (let i = 0; i < n; i++) await fn(i);
  const c = process.cpuUsage(c0); const per = (c.user + c.system) / 1000 / n;
  rows.push({ label, n, cpu_ms: Number(per.toFixed(3)), wall_ms: Number(((performance.now() - t0) / n).toFixed(3)) });
  console.error(`${label.padEnd(56)} n=${String(n).padStart(3)}  cpu ${per.toFixed(2)} ms/req`);
}
const admin = await signIn("https://client.test/oauth/admin.json");
const reader = await signIn("https://client.test/oauth/reader.json");
const ok = await tool(admin.access_token, "approve_write", { connection_id: reader.conn, code: reader.pair });
if (!/approved/.test(ok)) throw new Error("approve failed: " + ok.slice(0, 200));
const R = reader.access_token;
// sanity: tools/list must work
const tl = await rpc(R, "tools/list"); if (!/inbox_append/.test(tl)) throw new Error("tools/list failed: " + tl.slice(0, 300));

await bench("GET / (preflight + per-request OAuthProvider)", 300, () => go(`${S}/`).then((r) => r.text()));
await bench("GET /.well-known/oauth-authorization-server", 300, () => go(`${S}/.well-known/oauth-authorization-server`).then((r) => r.text()));
await bench("POST /mcp no token (401)", 300, () => go(`${S}/mcp`, { method: "POST" }).then((r) => r.text()));
await bench("GET /authorize refused domain", 300, () => go(`${S}/authorize?client_id=https%3A%2F%2Fevil.test%2Fx.json`).then((r) => r.text()));
await bench("MCP tools/list (read+write connection)", 200, () => rpc(R, "tools/list"));
await bench("MCP tools/list (admin connection)", 200, () => rpc(admin.access_token, "tools/list"));
await bench("MCP list_skills", 200, () => tool(R, "list_skills"));
await bench("MCP read_note small", 200, () => tool(R, "read_note", { path: "notes/ideas.md" }));
await bench("MCP search_notes", 200, () => tool(R, "search_notes", { query: "banana" }));
await bench("MCP list_notes (5 files)", 200, () => tool(R, "list_notes"));
await bench("MCP inbox_append small", 100, (i) => tool(R, "inbox_append", { content: `x ${i} ${Math.random()}` }));
await bench("MCP begin_edit+commit_edit small", 100, async (i) => { const b = JSON.parse((await tool(R, "begin_edit", { path: "notes/work/todo.md" })).match(/\{.*\}/s)[0]); const sha = JSON.parse(b.result.content[0].text).sha; await tool(R, "commit_edit", { path: "notes/work/todo.md", content: `# Todo ${i} ${Math.random()}\n`, sha }); });
await bench("MCP list_grants (admin)", 100, () => tool(admin.access_token, "list_grants"));
await bench("POST /oauth/token refresh", 100, async () => { const r = await go(`${S}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: admin.refresh_token, client_id: "https://client.test/oauth/admin.json" }) }); const j = await r.json(); admin.refresh_token = j.refresh_token ?? admin.refresh_token; admin.access_token = j.access_token ?? admin.access_token; });
await bench("full sign-in (authorize GET+POST, callback, token)", 50, () => signIn("https://client.test/oauth/reader.json"));
files.set("notes/big.md", "word ".repeat(180_000));
await bench("MCP read_note ~900 KB", 30, () => tool(R, "read_note", { path: "notes/big.md" }));
await bench("MCP inbox_append ~250 KB (secret scan)", 30, (i) => tool(R, "inbox_append", { content: `${i} ` + "lorem ipsum dolor ".repeat(14_000) }));
for (let i = 0; i < 5000; i++) files.set(`notes/bulk/n${String(i).padStart(5, "0")}.md`, "x");
await bench("MCP list_notes 5,000+ files", 30, () => tool(R, "list_notes"));
// mock-only baselines: the fake upstream's own CPU for the heavy cases (subtract these)
await bench("BASELINE mock: GET contents notes/big.md (~900 KB)", 30, () => fetch(`https://api.github.com/repos/${REPO}/contents/notes/big.md`).then((r) => r.text()));
await bench("BASELINE mock: GET repo + tree (5,000+ files)", 30, async () => { await fetch(`https://api.github.com/repos/${REPO}`).then((r) => r.text()); await fetch(`https://api.github.com/repos/${REPO}/git/trees/main?recursive=1`).then((r) => r.text()); });
await bench("BASELINE mock: GET+PUT inbox ~250 KB", 30, async (i) => { const c = Buffer.from(`${i}${Math.random()} ` + "lorem ipsum dolor ".repeat(14_000)).toString("base64"); await fetch(`https://api.github.com/repos/${REPO}/contents/inbox/b${i}${Math.random()}.md`, { method: "PUT", body: JSON.stringify({ message: "m", content: c }) }).then((r) => r.text()); });
// mock-only baseline: one fake upstream round trip, to show mock overhead
await bench("BASELINE mock fetch only (contents GET)", 300, () => fetch(`https://api.github.com/repos/${REPO}/contents/notes/ideas.md`).then((r) => r.text()));
const loop0 = performance.now(); let s = 0; for (let i = 0; i < 1e8; i++) s += i % 7; const loopMs = performance.now() - loop0;
console.error(`calibration: 1e8-iteration loop = ${loopMs.toFixed(0)} ms (modern desktop CPU ≈ 70-100 ms)`);
const { writeFileSync } = await import("node:fs");
writeFileSync(process.argv[3] ?? "bench-node.json", JSON.stringify({ when: new Date().toString(), node: process.version, calibration_loop_1e8_ms: Math.round(loopMs), rows }, null, 2));
