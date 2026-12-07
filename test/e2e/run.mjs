// TEST-ONLY end-to-end scenario against `wrangler dev` + fake GitHub.
// Prereqs: node test/e2e/fake-github.mjs ; npx wrangler dev -c test/e2e/wrangler.e2e.jsonc (fresh .wrangler state)
// Usage: node test/e2e/run.mjs [out.json]
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Browser, call, connect, fakeCtl, fakeLog, fakeState, hidden, SERVER, REDIRECT } from "./lib.mjs";

const ADMIN_ID = "https://client.test/oauth/admin.json";
const READER_ID = "https://client.test/oauth/reader.json";
const results = [];
let failures = 0;
function check(name, ok, evidence) {
  results.push({ name, ok: Boolean(ok), evidence });
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  :: ${JSON.stringify(evidence).slice(0, 400)}`}`);
}
const toolNames = async (c) => (await c.listTools()).tools.map((t) => t.name).sort();
const READ_TOOLS = ["get_skill", "list_notes", "list_skills", "read_note", "search_notes"];
const WRITE_TOOLS = ["begin_edit", "commit_edit", "inbox_append"];
const ADMIN_TOOLS = ["approve_write", "grant_admin", "list_grants", "revoke_admin", "revoke_grant"];
const sorted = (...a) => a.flat().sort();
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const KV_DIR = new URL("./.wrangler/state/v3/kv/", import.meta.url).pathname;
function kvSnapshot() {
  if (!existsSync(`${KV_DIR}miniflare-KVNamespaceObject`)) return { blobs: 0, keys: [], fresh: true };
  const blobs = existsSync(`${KV_DIR}e2e-local-only/blobs`) ? readdirSync(`${KV_DIR}e2e-local-only/blobs`).length : 0;
  const db = readdirSync(`${KV_DIR}miniflare-KVNamespaceObject`).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  if (!db) return { blobs, keys: [] };
  const keys = execFileSync("python3", ["-c", `import sqlite3;c=sqlite3.connect('${KV_DIR}miniflare-KVNamespaceObject/${db}');print('\\n'.join(r[0] for r in c.execute('select key from _mf_entries order by key')))`]).toString().trim().split("\n").filter(Boolean);
  return { blobs, keys };
}

// ------------------------------------------------------------------ A. discovery
{
  const r = await fetch(`${SERVER}/mcp`, { method: "POST" });
  check("A1 /mcp without token -> 401 + WWW-Authenticate resource_metadata", r.status === 401 && /resource_metadata=/.test(r.headers.get("www-authenticate") ?? ""), { status: r.status, www: r.headers.get("www-authenticate") });
  const prm = await (await fetch(`${SERVER}/.well-known/oauth-protected-resource/mcp`)).json();
  check("A2 protected resource metadata", prm.resource === `${SERVER}/mcp` && prm.authorization_servers?.[0] === SERVER, prm);
  const as = await (await fetch(`${SERVER}/.well-known/oauth-authorization-server`)).json();
  check("A3 AS metadata: CIMD supported, no registration_endpoint (DCR off), S256 only", as.client_id_metadata_document_supported === true && !as.registration_endpoint && eq(as.code_challenge_methods_supported, ["S256"]), { cimd: as.client_id_metadata_document_supported, reg: as.registration_endpoint ?? null, pkce: as.code_challenge_methods_supported, iss: as.authorization_response_iss_parameter_supported });
  const reg = await fetch(`${SERVER}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "dcr" }) });
  check("A4 POST /oauth/register -> 404 (DCR off)", reg.status === 404, { status: reg.status });
}

// ------------------------------------------- B. non-allowed CIMD domains refused before any KV write
{
  const before = kvSnapshot();
  const logBefore = (await fakeLog()).length;
  const evil = ["https://evil.test/oauth/client.json", "https://client.test.evil.test/oauth/client.json", "http://client.test/oauth/admin.json", "https://client.test"];
  const statuses = [];
  for (const id of evil) {
    const u = new URL(`${SERVER}/authorize`);
    u.search = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: "x".repeat(43), code_challenge_method: "S256", scope: "vault:read" }).toString();
    const r = await fetch(u, { redirect: "manual" });
    statuses.push([id, r.status]);
  }
  const tok = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: "1001:a:b", client_id: evil[0], redirect_uri: REDIRECT, code_verifier: "v".repeat(43) }) });
  statuses.push(["token", tok.status]);
  const after = kvSnapshot();
  const fetched = (await fakeLog()).slice(logBefore).filter((e) => e.host === "evil.test" || e.host === "client.test");
  check("B1 non-allowed client_ids -> 403 on /authorize, 401 on /oauth/token", statuses.slice(0, 4).every(([, s]) => s === 403) && tok.status === 401, statuses);
  check("B2 refused clients cause zero KV writes and zero CIMD fetches", after.blobs === before.blobs && eq(after.keys, before.keys) && fetched.length === 0, { blobsBefore: before.blobs, blobsAfter: after.blobs, keysBefore: before.keys.length, keysAfter: after.keys.length, cimdFetches: fetched });
}

// --------------------------------------------- C. not-allowlisted GitHub user refused at callback
{
  const before = kvSnapshot();
  const r = await connect(READER_ID, "intruder", { user: 2002 });
  const after = kvSnapshot();
  const newKeys = after.keys.filter((k) => !before.keys.includes(k));
  check("C1 GitHub user 2002 (not allowlisted) refused at /callback, no grant written", r.human?.callbackStatus === 403 && !newKeys.some((k) => k.startsWith("grant:") || k.startsWith("perm:")), { callback: r.human?.callbackStatus, newKeys });
}

// ------------------------------------------------ D. admin (bootstrap) client connects
const admin = await connect(ADMIN_ID, "admin-client");
{
  const h = admin.human;
  const html = h.consentHtml;
  check("D1 consent page: phishing warning, verified domain, loopback warning, no write checkbox, client id shown",
    /Only approve if you clicked/.test(html) && /client\.test<\/strong> \(verified domain\)/.test(html) && /Access will be sent to a program on this computer/.test(html) && !/type="checkbox"/.test(html) && html.includes(ADMIN_ID),
    { status: h.consentStatus });
  const hd = h.consentHeaders;
  check("D2 consent headers: CSP frame-ancestors none, X-Frame-Options DENY, no-store",
    /frame-ancestors 'none'/.test(hd["content-security-policy"] ?? "") && hd["x-frame-options"] === "DENY" && /no-store/.test(hd["cache-control"] ?? ""),
    { csp: hd["content-security-policy"], xfo: hd["x-frame-options"], cc: hd["cache-control"] });
  check("D3 GitHub authorize: no scope, PKCE S256, exact callback", !/[?&]scope=/.test(h.githubAuthorize) && /code_challenge_method=S256/.test(h.githubAuthorize) && h.githubAuthorize.includes(encodeURIComponent(`${SERVER}/callback`)), h.githubAuthorize.replace(/state=[^&]+/, "state=…").replace(/code_challenge=[^&]+/, "code_challenge=…"));
  check("D4 Connected page shows pairing code + connection id, Continue carries code+iss", Boolean(h.pairingCode && h.connectionId && h.callbackParams?.get("code") && h.callbackParams?.get("iss") === SERVER), { pairingCode: h.pairingCode ? "XXXX-XXXX (shown)" : null, connectionId: h.connectionId, iss: h.callbackParams?.get("iss") });
  check("D5 SDK client used CIMD client_id URL (no DCR)", admin.provider._info?.client_id === ADMIN_ID, admin.provider._info);
  check("D6 tokens issued: access+refresh, scope vault:read only", Boolean(admin.provider._tokens?.access_token && admin.provider._tokens?.refresh_token) && admin.provider._tokens.scope === "vault:read", { scope: admin.provider._tokens?.scope, expires_in: admin.provider._tokens?.expires_in, token_type: admin.provider._tokens?.token_type });
  const names = await toolNames(admin.client);
  check("D7 admin tools/list = read + admin (no write tools before approval)", eq(names, sorted(READ_TOOLS, ADMIN_TOOLS)), names);
}

// ------------------------------------------------ E. reader client connects
const reader = await connect(READER_ID, "reader-client");
{
  const names = await toolNames(reader.client);
  check("E1 reader tools/list = read-only 5 tools", eq(names, sorted(READ_TOOLS)), names);
  check("E2 reader got its own pairing code + connection id", Boolean(reader.human.pairingCode && reader.human.connectionId && reader.human.connectionId !== admin.human.connectionId), { conn: reader.human.connectionId });
}

// ------------------------------------------------ F. every read tool
{
  const c = reader.client;
  let r = await call(c, "list_skills");
  check("F1 list_skills", !r.isError && r.json?.skills?.[0]?.name === "email-reply", r.json ?? r);
  r = await call(c, "get_skill", { name: "email-reply" });
  check("F2 get_skill returns content+sha", !r.isError && /Keep it short/.test(r.json?.content ?? "") && /^[0-9a-f]{40}$/.test(r.json?.sha ?? ""), r.json ? { path: r.json.path, sha: r.json.sha } : r);
  r = await call(c, "search_notes", { query: "banana" });
  const paths = (r.json?.results ?? r.json?.hits ?? r.json?.matches ?? []).map((x) => x.path);
  check("F3 search_notes 'banana' finds notes/ideas.md, hides private/ and .obsidian/", !r.isError && paths.includes("notes/ideas.md") && !paths.some((p) => p.startsWith("private/") || p.startsWith(".obsidian/")), { paths, raw: r.json ? Object.keys(r.json) : r });
  r = await call(c, "list_notes");
  const lp = r.json?.paths ?? [];
  check("F4 list_notes: only readable prefixes, no symlink/submodule/private/hidden/root", !r.isError && lp.includes("notes/ideas.md") && lp.includes("inbox/README.md") && !lp.some((p) => p === "notes/link.md" || p === "notes/sub" || p.startsWith("private/") || p.startsWith(".") || p === "README.md"), lp);
  r = await call(c, "list_notes", { dir: "notes/work" });
  check("F5 list_notes dir filter", !r.isError && eq(r.json?.paths, ["notes/work/todo.md"]), r.json ?? r);
  r = await call(c, "read_note", { path: "notes/ideas.md" });
  check("F6 read_note returns content+sha", !r.isError && /banana bread/.test(r.json?.content ?? "") && r.json?.sha?.length === 40, r.json ? { sha: r.json.sha } : r);
  const bad = {};
  for (const p of ["notes/link.md", "private/secret.md", "../private/secret.md", "notes/%2e%2e/private/secret.md", ".obsidian/workspace.md", "/etc/passwd", "notes\\ideas.md", "README.md"]) {
    const x = await call(c, "read_note", { path: p });
    bad[p] = { isError: x.isError, msg: (x.text ?? x.thrown ?? "").slice(0, 90) };
  }
  check("F7 read_note refuses symlink, private, traversal, %, hidden, absolute, backslash, root", Object.values(bad).every((v) => v.isError) && !JSON.stringify(bad).includes("TOP SECRET"), bad);
  r = await call(c, "inbox_append", { content: "x" });
  check("F8 read-only connection cannot call write tool", r.isError, r);
}

// ------------------------------------------------ G. approve_write with code
const readerConn = reader.human.connectionId;
const adminConn = admin.human.connectionId;
{
  const a = admin.client;
  let r = await call(a, "list_grants");
  const conns = r.json?.connections ?? [];
  const rv = conns.find((x) => x.connection_id === readerConn);
  check("G1 list_grants shows reader with pending write request, no code exposed", !r.isError && rv?.pending_write_request && !JSON.stringify(r.json).includes(reader.human.pairingCode) && !JSON.stringify(r.json).includes(reader.human.pairingCode.replace("-", "")), { n: conns.length, reader: rv });
  r = await call(a, "approve_write", { connection_id: adminConn, code: admin.human.pairingCode });
  check("G2 admin cannot approve its own write", r.isError && /own write/.test(r.text), r.text);
  r = await call(a, "approve_write", { connection_id: readerConn, code: "AAAA-AAAA" });
  check("G3 wrong code -> code_mismatch, attempts counted", r.isError && /does not match.*4 attempt/.test(r.text), r.text);
  r = await call(a, "approve_write", { connection_id: readerConn, code: reader.human.pairingCode.toLowerCase().replace("-", " ") });
  check("G4 correct code (lower-case, space) -> approved", !r.isError && r.json?.approved === true, r.json ?? r.text);
  r = await call(a, "approve_write", { connection_id: readerConn, code: reader.human.pairingCode });
  check("G5 code is single-use", r.isError && /no_pending_request|No pending/.test(r.text), r.text);
  const names = await toolNames(reader.client);
  check("G6 reader tools/list now includes write tools (same token, next request)", eq(names, sorted(READ_TOOLS, WRITE_TOOLS)), names);
  const st = await fakeState();
  const audit = Object.entries(st.files).find(([p]) => p.startsWith(".mcp-audit/"));
  check("G7 audit log committed to vault .mcp-audit/<YYYY-MM>.md with approve + failed-code entries", audit && /approve_write_failed_code/.test(audit[1]) && /\| approve_write \|/.test(audit[1]) && /write_requested/.test(audit[1]), audit ? { path: audit[0], lines: audit[1].split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" | ").slice(1, 3).join(" | ")) } : null);
}

// ------------------------------------------------ H. writes
{
  const c = reader.client;
  let r = await call(c, "inbox_append", { content: "Remember: buy oat milk.", title: "Groceries" });
  const st = await fakeState();
  const newPath = r.json?.path;
  const commit = st.commits.find((x) => x.message.startsWith(`inbox: add ${newPath}`));
  check("H1 inbox_append creates server-named file under inbox/", !r.isError && /^inbox\/\d{4}-\d{2}-\d{2}T\d{6}Z-e2e-reader-client-groceries-[0-9a-f]{6}\.md$/.test(newPath ?? "") && st.files[newPath]?.includes("oat milk"), r.json ?? r.text);
  check("H2 commit message has 4 trailers; author = client name <client.test@one-vault-mcp.invalid>", commit && /Written-by: E2E Reader Client\nClient-Id: https:\/\/client\.test\/oauth\/reader\.json\nGrant-User: 1001\nTool: inbox_append/.test(commit.message) && commit.author?.email === "client.test@one-vault-mcp.invalid", commit);
  r = await call(c, "inbox_append", { content: "my key ghp_" + "A".repeat(36) });
  check("H3 secret in content refused, matched string not echoed", r.isError && !r.text.includes("ghp_AAAA"), r.text);
  r = await call(c, "begin_edit", { path: "notes/ideas.md" });
  const sha1 = r.json?.sha;
  check("H4 begin_edit returns sha", !r.isError && sha1?.length === 40, r.json ?? r.text);
  r = await call(c, "commit_edit", { path: "notes/ideas.md", content: "# Ideas\n\nbanana bread v2\n", sha: sha1 });
  check("H5 commit_edit with current sha -> committed", !r.isError && r.json?.sha && r.json.sha !== sha1, r.json ?? r.text);
  r = await call(c, "commit_edit", { path: "notes/ideas.md", content: "# Ideas\n\nstale write\n", sha: sha1 });
  check("H6 commit_edit with stale sha -> sha_conflict, file unchanged", r.isError && /conflict/i.test(r.text) && (await fakeState()).files["notes/ideas.md"].includes("v2"), r.text);
  r = await call(c, "begin_edit", { path: "notes/ideas.md" });
  const sha2 = r.json.sha;
  await fakeCtl("mutate", { path: "notes/ideas.md", content: "# Ideas\n\nedited on laptop\n" });
  r = await call(c, "commit_edit", { path: "notes/ideas.md", content: "# Ideas\n\nAI edit\n", sha: sha2 });
  check("H7 concurrent external edit between begin/commit -> conflict, laptop edit kept", r.isError && /conflict/i.test(r.text) && (await fakeState()).files["notes/ideas.md"].includes("laptop"), r.text);
  r = await call(c, "begin_edit", { path: "notes/ideas.md" });
  await fakeCtl("force-next-put", { status: 409, message: "notes/ideas.md does not match (simulated race)" });
  r = await call(c, "commit_edit", { path: "notes/ideas.md", content: "# Ideas\n\nAI edit after race\n", sha: r.json.sha });
  check("H8 one transient 409 with unchanged sha -> retried once, committed", !r.isError && (await fakeState()).files["notes/ideas.md"].includes("after race"), r.json ?? r.text);
  r = await call(c, "begin_edit", { path: "notes/ideas.md" });
  const nCommits = (await fakeState()).commits.length;
  r = await call(c, "commit_edit", { path: "notes/ideas.md", content: (await fakeState()).files["notes/ideas.md"], sha: r.json.sha });
  check("H9 commit_edit with identical content -> changed:false, no new commit", !r.isError && r.json?.changed === false && r.json?.commit === null && (await fakeState()).commits.length === nCommits, r.json ?? r.text);
  for (const [p, label] of [["notes/new-file.md", "H10 commit_edit cannot create a file in notes/"], ["skills/email-reply.md", "H11 commit_edit cannot write skills/"], ["inbox/README.md", "H12 commit_edit cannot write inbox/"]]) {
    const x = await call(c, "commit_edit", { path: p, content: "x", sha: "0".repeat(40) });
    check(label, x.isError, x.text);
  }
  // GitHub refusing the author email (simulated 422 that is NOT "sha wasn't supplied")
  await fakeCtl("reject-invalid-email", { on: true });
  const before = (await fakeState()).commits.length;
  r = await call(c, "inbox_append", { content: "email test" });
  check("H13 GitHub 422 for author email -> reported as upstream_error (not 'already exists')", r.isError && /upstream_error|GitHub returned 422/.test(r.text) && !/temporary_conflict|already exists/i.test(r.text), r.text);
  await fakeCtl("reject-invalid-email", { on: false });
  check("H14 nothing committed while email rejected", (await fakeState()).commits.length === before, null);
}

// ------------------------------------------------ I. admin promotion + /admin
const browser = new Browser();
async function adminLogin(user = 1001) {
  let r = await browser.go(`${SERVER}/admin/login`);
  let loc = r.headers.get("location");
  const gh = new URL(loc);
  gh.searchParams.set("e2e_user", String(user));
  r = await browser.go(gh.toString());
  r = await browser.go(r.headers.get("location"));
  return r;
}
async function adminPage() {
  const r = await browser.go(`${SERVER}/admin`);
  return { status: r.status, html: await r.text(), headers: Object.fromEntries(r.headers) };
}
{
  let r = await call(admin.client, "grant_admin", { connection_id: readerConn });
  check("I1 grant_admin -> pending_confirmation only", !r.isError && r.json?.status === "pending_confirmation", r.json ?? r.text);
  check("I2 reader not admin yet", eq(await toolNames(reader.client), sorted(READ_TOOLS, WRITE_TOOLS)), null);
  r = await call(admin.client, "grant_admin", { connection_id: adminConn });
  check("I3 grant_admin on self refused", r.isError, r.text);

  let p = await adminPage();
  check("I4 /admin signed out -> login page", p.status === 200 && /Sign in with GitHub/.test(p.html), { status: p.status });
  const bad = await adminLogin(2002);
  check("I5 /admin login as non-allowlisted user -> 403", bad.status === 403, { status: bad.status });
  const ok = await adminLogin(1001);
  check("I6 /admin login as owner -> 303 to /admin with __Host- session cookie", ok.status === 303 && [...browser.jar.keys()].some((k) => k.startsWith("__Host-")), { status: ok.status, cookies: [...browser.jar.keys()] });
  p = await adminPage();
  const csrf = hidden(p.html, "csrf");
  check("I7 dashboard lists connections, pending promotion, audit log; CSP + no-store + DENY", /Admin promotions waiting for you/.test(p.html) && p.html.includes(readerConn) && /Permission changes \(audit log\)/.test(p.html) && /request_admin/.test(p.html) && /no-store/.test(p.headers["cache-control"] ?? "") && p.headers["x-frame-options"] === "DENY", { csp: p.headers["content-security-policy"] });
  // CSRF negatives
  let x = await browser.go(`${SERVER}/admin/perm`, { method: "POST", body: new URLSearchParams({ action: "confirm_admin", connection_id: readerConn }), headers: { "content-type": "application/x-www-form-urlencoded", origin: SERVER } });
  check("I8 POST without CSRF token -> 403", x.status === 403, { status: x.status });
  x = await browser.go(`${SERVER}/admin/perm`, { method: "POST", body: new URLSearchParams({ csrf, action: "confirm_admin", connection_id: readerConn }), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" } });
  check("I9 POST with token but cross-site Origin -> 403", x.status === 403, { status: x.status });
  x = await fetch(`${SERVER}/admin/perm`, { method: "POST", body: new URLSearchParams({ csrf, action: "confirm_admin", connection_id: readerConn }), headers: { "content-type": "application/x-www-form-urlencoded", origin: SERVER } });
  check("I10 POST without session cookie -> 401", x.status === 401, { status: x.status });
  x = await browser.go(`${SERVER}/admin`, { method: "GET" });
  check("I11 promotion still pending after refused POSTs", /Admin promotions waiting/.test(await x.text()), null);
  x = await browser.post(`${SERVER}/admin/perm`, { csrf, action: "confirm_admin", connection_id: readerConn });
  check("I12 confirm_admin with CSRF + same-origin -> 303", x.status === 303, { status: x.status, loc: x.headers.get("location") });
  check("I13 reader is now admin (admin tools appear)", eq(await toolNames(reader.client), sorted(READ_TOOLS, WRITE_TOOLS, ADMIN_TOOLS)), await toolNames(reader.client));

  // J. last-admin protection
  r = await call(reader.client, "revoke_admin", { connection_id: readerConn });
  check("J1 revoke_admin on reader (2 admins) -> ok", !r.isError && r.json?.revoked_admin === true, r.json ?? r.text);
  r = await call(admin.client, "revoke_admin", { connection_id: adminConn });
  check("J2 last admin cannot remove itself via MCP", r.isError && /last admin/i.test(r.text), r.text);
  r = await call(admin.client, "revoke_grant", { connection_id: adminConn });
  check("J3 last admin cannot revoke its own grant via MCP", r.isError && /last admin/i.test(r.text), r.text);

  // K. emergency switch on /admin
  p = await adminPage();
  x = await browser.post(`${SERVER}/admin/mcp-admin`, { csrf: hidden(p.html, "csrf"), disabled: "1" });
  check("K1 emergency switch OFF -> admin tools vanish for bootstrap admin", x.status === 303 && eq(await toolNames(admin.client), sorted(READ_TOOLS)), await toolNames(admin.client));
  p = await adminPage();
  x = await browser.post(`${SERVER}/admin/mcp-admin`, { csrf: hidden(p.html, "csrf"), disabled: "0" });
  check("K2 emergency switch back ON -> admin tools return", eq(await toolNames(admin.client), sorted(READ_TOOLS, ADMIN_TOOLS)), null);
  // /admin allow_write for the admin's own connection (self-approval path)
  p = await adminPage();
  x = await browser.post(`${SERVER}/admin/perm`, { csrf: hidden(p.html, "csrf"), action: "allow_write", connection_id: adminConn });
  check("K3 /admin Allow writes for admin's own connection", x.status === 303 && eq(await toolNames(admin.client), sorted(READ_TOOLS, WRITE_TOOLS, ADMIN_TOOLS)), await toolNames(admin.client));
}

// ------------------------------------------------ L. token refresh
{
  const t = admin.provider._tokens;
  const r = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: ADMIN_ID }) });
  const nt = await r.json();
  check("L1 refresh_token grant -> new access token (scope vault:read)", r.status === 200 && nt.access_token && nt.access_token !== t.access_token && nt.scope === "vault:read", { status: r.status, scope: nt.scope, rotated_refresh: nt.refresh_token !== t.refresh_token });
  admin.provider.saveTokens(nt);
  check("L2 MCP works with refreshed token, permissions preserved", eq(await toolNames(admin.client), sorted(READ_TOOLS, WRITE_TOOLS, ADMIN_TOOLS)), null);
  const r2 = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: READER_ID }) });
  check("L3 refresh token presented by a different client_id -> rejected", r2.status >= 400, { status: r2.status });
}

// ------------------------------------------------ M. revoke_grant
{
  const r = await call(admin.client, "revoke_grant", { connection_id: readerConn });
  check("M1 admin revoke_grant(reader) -> revoked", !r.isError && r.json?.revoked === true, r.json ?? r.text);
  const raw = await fetch(`${SERVER}/mcp`, { method: "POST", headers: { authorization: `Bearer ${reader.provider._tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  check("M2 revoked reader token -> 401 on next /mcp request", raw.status === 401, { status: raw.status });
  const kv = kvSnapshot();
  check("M3 reader perm:conn record deleted", !kv.keys.includes(`perm:conn:${readerConn}`), null);
}

const summary = { when: new Date().toString(), server: SERVER, passed: results.filter((r) => r.ok).length, failed: failures, results };
writeFileSync(process.argv[2] ?? "e2e-results.json", JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
