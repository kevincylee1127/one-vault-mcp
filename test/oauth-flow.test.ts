import { env as baseEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { authorizeUrl, BASE, call, fakeGitHub, INIT, makeEnv, mcp, newCounter, runFlow, stubNetwork, type FakeGitHub } from "./flow";

let gh: FakeGitHub;
let fetchMock: ReturnType<typeof stubNetwork>;

beforeEach(() => {
  gh = fakeGitHub();
  fetchMock = stubNetwork(gh);
});
afterEach(() => vi.unstubAllGlobals());

const toolNames = async (token: string, o: Partial<Env> = {}) => {
  const r = await mcp(token, "tools/list", {}, o);
  return ((r.body.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name).sort();
};

describe("client allowlist runs before the library touches KV", () => {
  it("refuses a CIMD client on another domain with zero KV operations and no metadata fetch", async () => {
    const c = newCounter();
    const res = await call(new Request(authorizeUrl("x".repeat(43), "https://evil.example/client.json")), makeEnv(c));
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("evil.example");
    expect(c).toEqual({ put: 0, delete: 0, get: 0, list: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses look-alike hosts (no suffix matching)", async () => {
    const c = newCounter();
    const res = await call(new Request(authorizeUrl("x".repeat(43), "https://app.example.evil.test/client.json")), makeEnv(c));
    expect(res.status).toBe(403);
    expect(c.put + c.get).toBe(0);
  });

  it("refuses DCR-style client IDs when DCR is off, and /oauth/register does not exist", async () => {
    const c = newCounter();
    expect((await call(new Request(authorizeUrl("x".repeat(43), "random-dcr-id")), makeEnv(c))).status).toBe(403);
    const reg = await call(
      new Request(`${BASE}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://x.test/cb"] }) }),
      makeEnv(c),
    );
    expect(reg.status).toBe(404);
    expect(c.put).toBe(0);
  });

  it("refuses token requests from a client that is not allowed, before the library", async () => {
    const c = newCounter();
    const res = await call(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "a:b:c", client_id: "https://evil.example/c.json" }),
      }),
      makeEnv(c),
    );
    expect(res.status).toBe(401);
    expect(c).toEqual({ put: 0, delete: 0, get: 0, list: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("unauthenticated /mcp gets 401 with resource metadata", async () => {
    const res = await call(new Request(`${BASE}/mcp`, { method: "POST", body: "{}" }), makeEnv(newCounter()));
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });
});

describe("consent page", () => {
  it("is shown every time, warns about phishing, escapes the name, cannot be framed, and has no write checkbox (v28)", async () => {
    gh.clientName = `<script>alert("x")</script>Evil`;
    const r = await runFlow({ allowWrite: false });
    expect(r.consentHtml).toContain("Only approve if you clicked");
    expect(r.consentHtml).not.toContain("<script>alert");
    expect(r.consentHtml).toContain("&#60;script&#62;");
    expect(r.consentHtml).not.toContain("allow_write");
    expect(r.consentHtml).toContain("starts <strong>read-only</strong>");
    expect(r.consentHeaders.get("X-Frame-Options")).toBe("DENY");
    expect(r.consentHeaders.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // Popup sign-ins (Gemini app) wait on window.opener; COOP same-origin would cut it.
    expect(r.consentHeaders.get("Cross-Origin-Opener-Policy")).toBeNull();
    // Chrome applies form-action to every redirect after Allow (GitHub, the app's
    // redirect_uri, and any hop the app adds, e.g. Google account linking): none here.
    const csp = r.consentHeaders.get("Content-Security-Policy") ?? "";
    expect(csp).not.toContain("form-action");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain("script-src");
    expect(r.consentHeaders.get("Cache-Control")).toContain("no-store");
    // Second authorization: the page appears again (no remembered consent).
    const r2 = await runFlow({ allowWrite: false });
    expect(r2.consentHtml).toContain("Only approve if you clicked");
  });

  it("says read-only when writes are off, with no code page", async () => {
    const r = await runFlow({ allowWrite: false, envOverrides: { ENABLE_WRITES: "false" } });
    expect(r.consentHtml).toContain("will be <strong>read-only</strong>");
    expect(r.callbackStatus).toBe(302); // no pairing page when writes are off
    expect(await toolNames(r.accessToken!)).not.toContain("inbox_append");
  });
});

describe("GitHub user allowlist", () => {
  it("refuses a non-allowlisted GitHub account at the callback without writing a grant", async () => {
    gh.userId = 2002;
    const r = await runFlow({ allowWrite: true });
    expect(r.callbackStatus).toBe(403);
    expect(r.accessToken).toBeUndefined();
    expect(r.kvDuring.callback.put).toBe(0);
    const grants = await (baseEnv as unknown as Env).OAUTH_KV.list({ prefix: "grant:2002:" });
    expect(grants.keys).toHaveLength(0);
  });
});

describe("full flow → MCP tools", () => {
  it("read-only grant: write tools are hidden and cannot be called", async () => {
    const { accessToken } = await runFlow({ allowWrite: false });
    expect((await mcp(accessToken!, "initialize", INIT)).body.result?.serverInfo?.name).toBe("one-vault-mcp");
    expect(await toolNames(accessToken!)).toEqual(["get_skill", "list_notes", "list_skills", "read_note", "search_notes"]);
    const r = await mcp(accessToken!, "tools/call", { name: "inbox_append", arguments: { content: "x" } });
    expect(JSON.stringify(r.body)).toMatch(/not found|Unknown tool|-32602|isError/i);
    expect(gh.puts).toHaveLength(0);
  });

  it("write grant: inbox_append commits with server-built trailers; ceiling, kill switch and removal cut it off immediately", async () => {
    gh.clientName = "Example App\nClient-Id: forged";
    const { accessToken } = await runFlow({ allowWrite: true });
    expect(await toolNames(accessToken!)).toEqual(["begin_edit", "commit_edit", "get_skill", "inbox_append", "list_notes", "list_skills", "read_note", "search_notes"]);

    const r = await mcp(accessToken!, "tools/call", { name: "inbox_append", arguments: { content: "an idea", title: "Idea" } });
    expect(r.body.result?.isError).toBeFalsy();
    expect(gh.puts).toHaveLength(1);
    const put = gh.puts[0]!;
    expect(put.url).toMatch(/^\/repos\/octo\/test-vault\/contents\/inbox\/\d{4}-\d{2}-\d{2}T\d{6}Z-example-app-client-id-fo-idea-[0-9a-f]{6}\.md$/);
    expect(put.body).not.toHaveProperty("sha");
    const message = String(put.body.message);
    expect(message.split("\n").filter((l) => l.startsWith("Client-Id: "))).toEqual(["Client-Id: https://app.example/oauth/client.json"]);
    expect(message).toContain("Grant-User: 1001\nTool: inbox_append");
    expect(put.body.author).toEqual({ name: "Example App Client-Id: forged", email: "app.example@one-vault-mcp.invalid" });

    // WRITE_CLIENTS is now an optional ceiling: a ceiling without this app removes writes.
    expect(await toolNames(accessToken!, { WRITE_CLIENTS: "https://app.example/other.json" })).not.toContain("inbox_append");
    expect(await toolNames(accessToken!, { WRITE_CLIENTS: "" })).toContain("inbox_append");
    expect(await toolNames(accessToken!, { ENABLE_WRITES: "false" })).not.toContain("commit_edit");
    const blocked = await mcp(accessToken!, "tools/list", {}, { ALLOWED_CLIENT_DOMAINS: "other.example" });
    expect(blocked.status).toBe(403);
    const noUser = await mcp(accessToken!, "tools/list", {}, { ALLOWED_GITHUB_USER_IDS: "" });
    expect(noUser.status).toBe(403);
  });

  it("read_note through the full stack", async () => {
    const { accessToken } = await runFlow({ allowWrite: false });
    const r = await mcp(accessToken!, "tools/call", { name: "read_note", arguments: { path: "notes/a.md" } });
    expect(JSON.parse(r.body.result.content[0].text)).toEqual({ path: "notes/a.md", content: "hello", sha: "3".repeat(40) });
    const bad = await mcp(accessToken!, "tools/call", { name: "read_note", arguments: { path: "private/x.md" } });
    expect(bad.body.result.isError).toBe(true);
  });

  it("measures KV operations for one full authorization (local miniflare, library 1.4.0)", async () => {
    const r = await runFlow({ allowWrite: true });
    const total = Object.values(r.kvDuring).reduce((n, c) => n + c.put + c.delete, 0);
    // Recorded for the build report; asserted loosely so a library update does not break CI.
    const refresh = newCounter();
    const res = await call(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r.refreshToken!, client_id: "https://app.example/oauth/client.json" }),
      }),
      makeEnv(refresh),
    );
    expect(res.status).toBe(200);
    console.log(`KV_MEASURE ${JSON.stringify(r.kvDuring)} total_writes_and_deletes=${total} refresh=${JSON.stringify(refresh)}`);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThan(20);
  });
});
