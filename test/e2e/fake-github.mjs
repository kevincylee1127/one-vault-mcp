// TEST-ONLY fake of the GitHub endpoints one-vault-mcp uses, plus fake CIMD hosts.
// Run: node test/e2e/fake-github.mjs  (listens on 127.0.0.1:${FAKE_PORT:-9787})
// The e2e Worker entry rewrites github.com / api.github.com / client.test / evil.test here
// and sends the original host in `x-e2e-host`.
//
// Semantics follow docs.github.com (fetched 2026-12-07) where documented; where GitHub
// does not document the exact status, the behaviour is marked ASSUMED and reported as such.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";

const PORT = Number(process.env.FAKE_PORT ?? 9787);
const REPO = process.env.FAKE_REPO ?? "kevin-test/vault";
const CLIENT_ID = process.env.FAKE_GH_CLIENT_ID ?? "Ov23li_e2e_fake";
const CLIENT_SECRET = process.env.FAKE_GH_CLIENT_SECRET ?? "e2e_fake_secret_not_real";
const REDIRECT_PORT = Number(process.env.E2E_REDIRECT_PORT ?? 53682);

const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
const b64 = (t) => Buffer.from(t, "utf8").toString("base64").replace(/(.{60})/g, "$1\n");

let files, symlinks, commits, codes, tokens, log, forceNext, rejectInvalidEmail;
function reset() {
  files = new Map(Object.entries({
    "skills/_index.json": JSON.stringify({
      version: 1,
      generated_at: "2026-12-07T00:00:00Z",
      skills: [{ name: "email-reply", description: "Draft a short reply in my tone.", path: "skills/email-reply.md" }],
    }, null, 2),
    "skills/email-reply.md": "---\nname: email-reply\ndescription: Draft a short reply in my tone.\n---\nKeep it short.\n",
    "notes/ideas.md": "# Ideas\n\nbanana bread recipe idea\n",
    "notes/work/todo.md": "# Todo\n\n- ship one-vault-mcp\n",
    "inbox/README.md": "AI inbox.\n",
    "private/secret.md": "TOP SECRET banana\n",
    ".obsidian/workspace.md": "obsidian banana\n",
    "README.md": "vault\n",
  }));
  symlinks = new Map([["notes/link.md", "private/secret.md"]]); // symlink -> private file
  commits = [{ sha: "0".repeat(40), message: "initial", date: "2026-12-07T00:00:00Z" }];
  codes = new Map();
  tokens = new Map();
  log = [];
  forceNext = null;
  rejectInvalidEmail = false;
}
reset();

const CIMD = {
  "client.test/oauth/admin.json": {
    client_name: "E2E Admin Client (Claude-Code-like)",
    redirect_uris: [`http://127.0.0.1:${REDIRECT_PORT}/callback`],
  },
  "client.test/oauth/reader.json": {
    client_name: "E2E Reader Client",
    redirect_uris: [`http://127.0.0.1:${REDIRECT_PORT}/callback`],
  },
  // Byte-for-byte copy of https://claude.ai/oauth/claude-code-client-metadata as fetched 2026-12-07 23:10 UTC
  // (client_id/redirect_uris/grant_types/... are overwritten below with the same values).
  "claude.ai/oauth/claude-code-client-metadata": { client_name: "Claude Code", client_uri: "https://claude.ai", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] },
  // Verbatim copies fetched 2026-12-07 23:1x UTC (served as-is, see VERBATIM below).
  "claude.ai/oauth/mcp-oauth-client-metadata": { verbatim: {"client_id":"https://claude.ai/oauth/mcp-oauth-client-metadata","client_name":"Claude","client_uri":"https://claude.ai","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"token_endpoint_auth_method":"none"} },
  "chatgpt.com/oauth/client.json": { verbatim: {"client_id":"https://chatgpt.com/oauth/client.json","client_uri":"https://chatgpt.com/","redirect_uris":["https://chatgpt.com/connector_platform_oauth_redirect"],"token_endpoint_auth_method":"private_key_jwt","token_endpoint_auth_methods_supported":["none","private_key_jwt"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"client_name":"ChatGPT","logo_uri":"https://persistent.oaistatic.com/sonic/misc/openai-logo.png","token_endpoint_auth_signing_alg":"RS256","jwks_uri":"https://chatgpt.com/oauth/jwks.json"} },
  "evil.test/oauth/client.json": { client_name: "Evil", redirect_uris: [`http://127.0.0.1:${REDIRECT_PORT}/callback`] },
};

function send(res, status, body, headers = {}) {
  const isStr = typeof body === "string";
  res.writeHead(status, { "content-type": isStr ? "text/plain" : "application/json", ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}

function newCommit(message, author) {
  const sha = randomBytes(20).toString("hex");
  commits.unshift({ sha, message, date: new Date().toISOString(), author });
  return sha;
}

function contentObj(path, text) {
  return { type: "file", encoding: "base64", size: Buffer.byteLength(text), name: path.split("/").pop(), path, content: b64(text), sha: blobSha(text) };
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

createServer(async (req, res) => {
  const host = req.headers["x-e2e-host"] ?? "localhost";
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const raw = req.method === "GET" ? "" : await body(req);
  const entry = { t: new Date().toISOString(), method: req.method, host, path: url.pathname, query: url.search, auth: req.headers.authorization ? "Bearer ***" : "", ua: req.headers["user-agent"] ?? "" };
  log.push(entry);

  // ---- test controls (only reachable directly on 127.0.0.1, never via the Worker rewrite)
  if (host === "localhost" && url.pathname.startsWith("/_e2e/")) {
    if (url.pathname === "/_e2e/log") return send(res, 200, log);
    if (url.pathname === "/_e2e/reset") { reset(); return send(res, 200, { ok: true }); }
    if (url.pathname === "/_e2e/state") return send(res, 200, { files: Object.fromEntries(files), commits });
    if (url.pathname === "/_e2e/mutate") { const { path, content } = JSON.parse(raw); files.set(path, content); newCommit(`external edit ${path}`, { name: "Kevin (laptop)", email: "k@example.invalid" }); return send(res, 200, { sha: blobSha(content) }); }
    if (url.pathname === "/_e2e/bulk") { const { count, prefix = "notes/bulk/", size = 200 } = JSON.parse(raw); for (let i = 0; i < count; i++) files.set(`${prefix}n${String(i).padStart(5, "0")}.md`, `# note ${i}\n` + "lorem ipsum ".repeat(Math.ceil(size / 12))); return send(res, 200, { files: files.size }); }
    if (url.pathname === "/_e2e/force-next-put") { forceNext = JSON.parse(raw); return send(res, 200, { ok: true }); }
    if (url.pathname === "/_e2e/reject-invalid-email") { rejectInvalidEmail = JSON.parse(raw).on; return send(res, 200, { ok: true }); }
    return send(res, 404, "no");
  }

  // ---- fake CIMD hosts
  const cimdKey = `${host}${url.pathname}`;
  // 1.4.1 check: a client ID URL answering 3xx must be refused (no redirect follow).
  if (cimdKey === "client.test/oauth/redirect.json") return send(res, 302, "", { location: "https://client.test/oauth/reader.json" });
  if (CIMD[cimdKey]) {
    if (CIMD[cimdKey].verbatim) return send(res, 200, CIMD[cimdKey].verbatim, { "cache-control": "max-age=60" });
    const doc = { client_id: `https://${cimdKey}`, ...CIMD[cimdKey], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
    return send(res, 200, doc, { "cache-control": "max-age=60" });
  }

  // ---- github.com OAuth
  if (host === "github.com" && url.pathname === "/login/oauth/authorize") {
    const p = url.searchParams;
    if (p.get("client_id") !== CLIENT_ID) return send(res, 400, "bad client_id");
    if (p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) return send(res, 400, "PKCE required in fake");
    const code = randomBytes(10).toString("hex");
    codes.set(code, { user: Number(p.get("e2e_user") ?? 1001), challenge: p.get("code_challenge"), redirect: p.get("redirect_uri") });
    const to = new URL(p.get("redirect_uri"));
    to.searchParams.set("code", code);
    to.searchParams.set("state", p.get("state") ?? "");
    return send(res, 302, "", { location: to.toString() });
  }
  if (host === "github.com" && url.pathname === "/login/oauth/access_token" && req.method === "POST") {
    const f = new URLSearchParams(raw);
    const c = codes.get(f.get("code"));
    codes.delete(f.get("code"));
    if (!c || f.get("client_id") !== CLIENT_ID || f.get("client_secret") !== CLIENT_SECRET || f.get("redirect_uri") !== c.redirect) return send(res, 200, { error: "bad_verification_code" });
    const chal = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
    if (chal !== c.challenge) return send(res, 200, { error: "invalid_grant", error_description: "PKCE mismatch" });
    const tok = `gho_fake_${randomBytes(8).toString("hex")}`;
    tokens.set(tok, c.user);
    return send(res, 200, { access_token: tok, token_type: "bearer", scope: "" });
  }

  if (host !== "api.github.com") return send(res, 404, "unknown host");
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (url.pathname === "/user") {
    const id = tokens.get(bearer);
    return id ? send(res, 200, { id, login: `user${id}` }) : send(res, 401, { message: "Bad credentials" });
  }
  if (bearer !== "github_pat_e2e_fake") return send(res, 401, { message: "Bad credentials" });
  const repoPrefix = `/repos/${REPO}`;
  if (url.pathname === repoPrefix) return send(res, 200, { full_name: REPO, default_branch: "main", private: true });
  if (url.pathname === `${repoPrefix}/git/trees/main`) {
    const tree = [...files.keys()].map((p) => ({ path: p, mode: "100644", type: "blob", sha: blobSha(files.get(p)), size: Buffer.byteLength(files.get(p)) }));
    for (const [p, target] of symlinks) tree.push({ path: p, mode: "120000", type: "blob", sha: blobSha(target) });
    tree.push({ path: "notes/sub", mode: "160000", type: "commit", sha: "1".repeat(40) });
    return send(res, 200, { sha: "t", tree, truncated: false });
  }
  if (url.pathname === `${repoPrefix}/commits`) {
    const n = Number(url.searchParams.get("per_page") ?? 30);
    return send(res, 200, commits.slice(0, n).map((c) => ({ sha: c.sha, html_url: `https://github.com/${REPO}/commit/${c.sha}`, commit: { message: c.message, author: { date: c.date, ...(c.author ?? {}) } } })));
  }
  if (url.pathname === "/graphql" && req.method === "POST") {
    const { variables = {} } = JSON.parse(raw);
    const repository = {};
    for (const [k, v] of Object.entries(variables)) {
      if (!/^e\d+$/.test(k)) continue;
      const path = String(v).replace(/^HEAD:/, "");
      repository[`f${k.slice(1)}`] = files.has(path) ? { text: files.get(path), isBinary: false, isTruncated: false } : null;
    }
    return send(res, 200, { data: { repository } });
  }
  if (url.pathname === "/search/code") {
    const q = url.searchParams.get("q") ?? "";
    if (!q.includes(`repo:${REPO}`)) return send(res, 422, { message: "Validation Failed" });
    const terms = [...q.matchAll(/"([^"]*)"/g)].map((m) => m[1].toLowerCase());
    const items = [...files.entries()].filter(([, t]) => terms.every((term) => t.toLowerCase().includes(term))).map(([p, t]) => ({ path: p, name: p.split("/").pop(), text_matches: [{ fragment: t.slice(0, 80) }] }));
    return send(res, 200, { total_count: items.length, incomplete_results: false, items });
  }
  const m = url.pathname.match(new RegExp(`^${repoPrefix.replace(/[/.]/g, "\\$&")}/contents/(.+)$`));
  if (m) {
    const path = m[1].split("/").map(decodeURIComponent).join("/");
    if (req.method === "GET") {
      if (symlinks.has(path)) {
        // docs: "If the content is a symlink and the symlink's target is a normal file ... responds with the content of the file."
        const target = symlinks.get(path);
        return files.has(target) ? send(res, 200, contentObj(target, files.get(target))) : send(res, 200, { type: "symlink", target, path, sha: blobSha(target), size: target.length });
      }
      if (files.has(path)) return send(res, 200, contentObj(path, files.get(path)));
      const dir = [...files.keys()].filter((p) => p.startsWith(`${path}/`));
      if (dir.length) return send(res, 200, dir.map((p) => ({ type: "file", path: p })));
      return send(res, 404, { message: "Not Found" });
    }
    if (req.method === "PUT") {
      const b = JSON.parse(raw);
      if (forceNext) { const f = forceNext; forceNext = null; return send(res, f.status, { message: f.message ?? "forced" }); }
      if (!b.message || typeof b.content !== "string") return send(res, 422, { message: "Invalid request." });
      if (b.author && (!b.author.name || !b.author.email)) return send(res, 422, { message: "Invalid request.\n\nauthor name/email required" });
      if (rejectInvalidEmail && b.author && /\.invalid$/.test(b.author.email)) return send(res, 422, { message: "Invalid request.\n\nauthor.email is invalid (simulated)" });
      const text = Buffer.from(b.content, "base64").toString("utf8");
      const exists = files.has(path);
      // Community-observed (not in docs): existing file + no sha -> 422 `"sha" wasn't supplied.`
      if (exists && !b.sha) return send(res, 422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.', documentation_url: "https://docs.github.com/rest/repos/contents#create-or-update-file-contents" });
      // Community-observed: stale sha -> 409 `<path> does not match <sha>`
      if (exists && b.sha !== blobSha(files.get(path))) return send(res, 409, { message: `${path} does not match ${b.sha}` });
      // ASSUMED: sha given for a missing file -> 422 (commit_edit never does this: it GETs first)
      if (!exists && b.sha) return send(res, 422, { message: "Invalid request.\n\nsha supplied for a file that does not exist (ASSUMED)" });
      files.set(path, text);
      const csha = newCommit(b.message, b.author);
      return send(res, exists ? 200 : 201, { content: { path, sha: blobSha(text) }, commit: { sha: csha, html_url: `https://github.com/${REPO}/commit/${csha}` } });
    }
  }
  return send(res, 404, { message: "Not Found (fake)" });
}).listen(PORT, "127.0.0.1", () => console.log(`fake github on 127.0.0.1:${PORT}`));
