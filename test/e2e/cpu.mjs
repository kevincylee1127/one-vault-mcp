// TEST-ONLY: approximate CPU time per request type in LOCAL workerd (wrangler dev),
// using the V8 CPU profiler over the inspector (ws://127.0.0.1:9229/ws).
// CPU ≈ sampled time not in "(idle)", divided by the number of requests.
// This is a LOCAL APPROXIMATION: different machine, profiler overhead, no production
// limits. Real numbers come only from the deployed Worker's CPU time metric.
import { writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { Browser, call, connect, fakeCtl, hidden, humanApprove, SERVER, REDIRECT } from "./lib.mjs";

const ws = new WebSocket("ws://127.0.0.1:9229/ws", { headers: { Origin: "https://devtools.devprod.cloudflare.dev" } });
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await cdp("Profiler.enable");
await cdp("Profiler.setSamplingInterval", { interval: 500 }); // µs

function cpuMs(profile) {
  const idle = new Set(profile.nodes.filter((n) => n.callFrame.functionName === "(idle)").map((n) => n.id));
  let t = 0;
  for (let i = 0; i < profile.samples.length; i++) if (!idle.has(profile.samples[i])) t += profile.timeDeltas[i] ?? 0;
  return t / 1000;
}
const rows = [];
async function measure(label, n, fn) {
  await fn(-1); // warm-up (JIT, caches) not measured
  await cdp("Profiler.start");
  for (let i = 0; i < n; i++) await fn(i);
  const { result } = await cdp("Profiler.stop");
  const per = cpuMs(result.profile) / n;
  rows.push({ label, n, cpu_ms_per_request: Number(per.toFixed(2)), samples: result.profile.samples.length });
  console.log(`${label.padEnd(58)} n=${String(n).padStart(2)}  ~${per.toFixed(2)} ms CPU/request`);
}

const ADMIN = "https://client.test/oauth/admin.json";
const READER = "https://client.test/oauth/reader.json";
const admin = await connect(ADMIN, "admin");
const reader = await connect(READER, "reader");
// approve reader writes via admin, so write tools exist
await call(admin.client, "approve_write", { connection_id: reader.human.connectionId, code: reader.human.pairingCode });

await measure("BASELINE: /__e2e/noop (wrapper only, no Worker code)", 20, () => fetch(`${SERVER}/__e2e/noop`).then((r) => r.text()));
await measure("GET / (preflight + per-request OAuthProvider + static page)", 20, () => fetch(`${SERVER}/`).then((r) => r.text()));
await measure("GET /.well-known/oauth-authorization-server", 20, () => fetch(`${SERVER}/.well-known/oauth-authorization-server`).then((r) => r.text()));
await measure("GET /authorize refused (non-allowed CIMD domain)", 20, () => fetch(`${SERVER}/authorize?client_id=https%3A%2F%2Fevil.test%2Fx.json&response_type=code`).then((r) => r.text()));
await measure("POST /mcp without token (401)", 20, () => fetch(`${SERVER}/mcp`, { method: "POST" }).then((r) => r.text()));
await measure("MCP tools/list (read-only connection)", 20, () => reader.client.listTools());
await measure("MCP tools/list (admin+write connection)", 20, () => admin.client.listTools());
await measure("MCP list_skills", 20, () => call(reader.client, "list_skills"));
await measure("MCP read_note (small)", 20, () => call(reader.client, "read_note", { path: "notes/ideas.md" }));
await measure("MCP search_notes", 10, () => call(reader.client, "search_notes", { query: "banana" }));
await measure("MCP list_notes (10 files)", 20, () => call(reader.client, "list_notes"));
await measure("MCP inbox_append (small)", 10, (i) => call(reader.client, "inbox_append", { content: `cpu test ${i}`, title: "cpu" }));
await measure("MCP begin_edit + commit_edit (small)", 10, async (i) => {
  const b = await call(reader.client, "begin_edit", { path: "notes/work/todo.md" });
  await call(reader.client, "commit_edit", { path: "notes/work/todo.md", content: `# Todo\n\n- iteration ${i} ${Math.random()}\n`, sha: b.json.sha });
});
await measure("MCP list_grants (admin)", 10, () => call(admin.client, "list_grants"));
// heavy cases
const big = "word ".repeat(180_000); // ~900 KB note
await fakeCtl("mutate", { path: "notes/big.md", content: big });
await measure("MCP read_note (~900 KB note)", 5, () => call(reader.client, "read_note", { path: "notes/big.md" }));
await measure("MCP inbox_append (~250 KB content, secret scan)", 5, (i) => call(reader.client, "inbox_append", { content: `${i} ` + "lorem ipsum dolor ".repeat(14_000) }));
await fakeCtl("bulk", { count: 5000 });
await measure("MCP list_notes (5,000+ files tree)", 5, () => call(reader.client, "list_notes"));
// OAuth flow pieces, measured as one combined sequence per iteration
await measure("full sign-in: GET+POST /authorize, /callback, POST /oauth/token", 5, async () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const u = new URL(`${SERVER}/authorize`);
  u.search = new URLSearchParams({ response_type: "code", client_id: READER, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", scope: "vault:read", resource: `${SERVER}/mcp` }).toString();
  const h = await humanApprove(u);
  const r = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: h.callbackParams.get("code"), client_id: READER, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${SERVER}/mcp` }) });
  await r.text();
});
let rt = admin.provider._tokens.refresh_token;
await measure("POST /oauth/token refresh_token", 10, async () => {
  const r = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: ADMIN }) });
  const j = await r.json();
  rt = j.refresh_token ?? rt;
});
const b = new Browser();
{ let r = await b.go(`${SERVER}/admin/login`); const gh = new URL(r.headers.get("location")); gh.searchParams.set("e2e_user", "1001"); r = await b.go(gh.toString()); await b.go(r.headers.get("location")); }
await measure("GET /admin dashboard (signed in; KV list + 3 GitHub calls)", 10, () => b.go(`${SERVER}/admin`).then((r) => r.text()));

ws.close();
writeFileSync(process.argv[2] ?? "cpu-results.json", JSON.stringify({ when: new Date().toString(), note: "LOCAL APPROXIMATION via V8 sampling profiler in wrangler dev (workerd). Not production CPU time.", rows }, null, 2));
process.exit(0);
