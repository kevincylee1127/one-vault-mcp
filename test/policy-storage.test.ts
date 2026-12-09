import { describe, expect, it, vi } from "vitest";
import { checkClient, type GrantProps } from "../src/auth/policy";
import { isEffectiveWriter, type ConnectionRecord } from "../src/perm/store";
import { ToolError } from "../src/errors";
import { base64ToUtf8, GitHubStorage, gitBlobSha, utf8ToBase64 } from "../src/github/storage";
import { TEST_CLIENT, testConfig } from "./helpers";

const props = (o: Partial<GrantProps> = {}): GrantProps => ({
  userId: "1001",
  clientId: TEST_CLIENT,
  clientName: "Example App",
  nameVerified: true,
  connectionId: "c_AAAAAAAAAAAAAAAA",
  ...o,
});

const rec = (o: Partial<ConnectionRecord> = {}): ConnectionRecord => ({
  v: 1,
  connectionId: "c_AAAAAAAAAAAAAAAA",
  userId: "1001",
  clientId: TEST_CLIENT,
  clientName: "Example App",
  nameVerified: true,
  createdAt: 0,
  updatedAt: 0,
  write: true,
  admin: false,
  adminRevoked: false,
  ...o,
});

describe("client allowlist", () => {
  const cfg = testConfig();
  it("matches the CIMD host exactly", () => {
    expect(checkClient("https://app.example/oauth/client.json", cfg)).toMatchObject({ allowed: true, kind: "cimd" });
    expect(checkClient("https://APP.example/x", cfg).allowed).toBe(true);
    for (const id of [
      "https://app.example.evil.test/x",
      "https://evil.app.example/x",
      "https://evilapp.example/x",
      "http://app.example/x",
      "https://app.example/",
      "https://app.example",
      "javascript:alert(1)",
    ]) {
      expect(checkClient(id, cfg).allowed).toBe(false);
    }
  });
  it("refuses non-URL (DCR) client IDs unless ENABLE_DCR=true", () => {
    expect(checkClient("abc123", cfg)).toEqual({ allowed: false, reason: "dcr_disabled" });
    expect(checkClient("abc123", testConfig({ ENABLE_DCR: "true" })).allowed).toBe(true);
    expect(checkClient(null, cfg).allowed).toBe(false);
  });
});

describe("write permission (v28): kill switch + optional ceiling + per-connection approval, checked every call", () => {
  const auth = { clientId: TEST_CLIENT };
  it("needs ENABLE_WRITES, an approved record for this very connection, and the ceiling", () => {
    expect(isEffectiveWriter(testConfig(), auth, props(), rec())).toBe(true);
    expect(isEffectiveWriter(testConfig({ ENABLE_WRITES: "false" }), auth, props(), rec())).toBe(false);
    expect(isEffectiveWriter(testConfig({ WRITE_CLIENTS: "https://app.example/other.json" }), auth, props(), rec())).toBe(false);
    expect(isEffectiveWriter(testConfig({ WRITE_CLIENTS: "" }), auth, props(), rec())).toBe(true);
    expect(isEffectiveWriter(testConfig(), auth, props(), rec({ write: false }))).toBe(false);
    expect(isEffectiveWriter(testConfig(), auth, props(), null)).toBe(false);
    expect(isEffectiveWriter(testConfig(), auth, props(), rec({ connectionId: "c_BBBBBBBBBBBBBBBB" }))).toBe(false);
    expect(isEffectiveWriter(testConfig(), auth, props(), rec({ userId: "2002" }))).toBe(false);
    expect(isEffectiveWriter(testConfig(), { clientId: "https://app.example/other.json" }, props(), rec())).toBe(false);
    expect(isEffectiveWriter(testConfig({ ALLOWED_CLIENT_DOMAINS: "x.example" }), auth, props(), rec())).toBe(false);
  });
  it("treats an empty user allowlist as nobody", () => {
    expect(testConfig({ ALLOWED_GITHUB_USER_IDS: "" }).allowedUserIds.size).toBe(0);
    expect([...testConfig({ ALLOWED_GITHUB_USER_IDS: "octocat, 12, 1e3" }).allowedUserIds]).toEqual(["12"]);
  });
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

describe("GitHubStorage (mocked fetch)", () => {
  it("reads via Contents API, sends the token only to api.github.com", async () => {
    const f = vi.fn(async (url: string | URL | Request) =>
      json({ type: "file", path: "notes/a b.md", sha: "s1", size: 2, encoding: "base64", content: utf8ToBase64("hé") }),
    );
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    const file = await s.getFile("notes/a b.md");
    expect(file).toMatchObject({ type: "file", path: "notes/a b.md", content: "hé" });
    const [url, init] = f.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/octo/vault/contents/notes/a%20b.md");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
    expect(url).not.toContain("ref=");
  });

  it("getTexts batches files through GraphQL with paths as variables only", async () => {
    let body: { query: string; variables: Record<string, string> } = { query: "", variables: {} };
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init!.body));
      return json({ data: { repository: { f0: { text: "hi", isBinary: false, isTruncated: false }, f1: { text: null, isBinary: true, isTruncated: false }, f2: null } } });
    });
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    const evil = 'notes/x") { id } }#.md';
    const out = await s.getTexts(["notes/a.md", "notes/b.bin", evil]);
    expect([...out]).toEqual([["notes/a.md", "hi"]]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0]![0])).toBe("https://api.github.com/graphql");
    expect(body.query).not.toContain("notes/");
    expect(body.variables).toMatchObject({ owner: "octo", name: "vault", e0: "HEAD:notes/a.md", e2: `HEAD:${evil}` });
  });

  it("create without sha: 422 means the file exists (no overwrite)", async () => {
    let body: Record<string, unknown> = {};
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init!.body));
      return json({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }, 422);
    });
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    expect(await s.createFile("inbox/x.md", "hi", "msg", { name: "A", email: "a@one-vault-mcp.invalid" })).toEqual({ ok: false, reason: "exists" });
    expect(body).not.toHaveProperty("sha");
    expect(body).not.toHaveProperty("branch");
  });

  it("create: a 422 that is not about sha (e.g. refused author email) is an upstream error, not 'exists'", async () => {
    const f = vi.fn(async () => json({ message: "Invalid request.\n\nauthor.email is invalid" }, 422));
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    await expect(s.createFile("inbox/x.md", "hi", "msg", { name: "A", email: "a@one-vault-mcp.invalid" })).rejects.toMatchObject({ code: "upstream_error" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("base64 helpers: UTF-8 round trip, GitHub's 60-column wrapping, large input", () => {
    const text = "héllo 世界 🙂\n" + "x".repeat(300_000);
    const b64 = utf8ToBase64(text);
    expect(b64).toBe(btoa(String.fromCharCode(...new TextEncoder().encode("héllo 世界 🙂\n"))).slice(0, 8) + b64.slice(8));
    expect(base64ToUtf8(b64)).toBe(text);
    const wrapped = b64.replace(/(.{60})/g, "$1\n");
    expect(base64ToUtf8(wrapped)).toBe(text);
    expect(utf8ToBase64("hé")).toBe("aMOp");
    expect(base64ToUtf8("aMOp\n")).toBe("hé");
  });

  it("maps rate limits to a clear error and never retries", async () => {
    const f = vi.fn(async () => json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" }));
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    await expect(s.searchCode(["a"])).rejects.toMatchObject({ code: "rate_limited" });
    expect(f).toHaveBeenCalledTimes(1);
    const f2 = vi.fn(async () => json({ message: "You have exceeded a secondary rate limit" }, 403));
    await expect(new GitHubStorage("tok", "octo/vault", f2 as unknown as typeof fetch).getFile("notes/a.md")).rejects.toBeInstanceOf(ToolError);
  });

  it("scopes code search to the repo with quoted terms", async () => {
    let url = "";
    const f = vi.fn(async (u: string) => {
      url = u;
      return json({ items: [{ path: "notes/a.md", text_matches: [{ fragment: "x" }] }] });
    });
    const s = new GitHubStorage("tok", "octo/vault", f as unknown as typeof fetch);
    await s.searchCode(["hello", "repo:evil/x"]);
    expect(decodeURIComponent(new URL(url).searchParams.get("q")!)).toBe('"hello" "repo:evil/x" repo:octo/vault');
  });

  it("computes git blob SHAs like git does", async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});
