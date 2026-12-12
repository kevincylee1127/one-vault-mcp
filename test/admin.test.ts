import { env as baseEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, csrfToken, readSession } from "../src/admin/session";
import type { Env } from "../src/config";
import { commitMessage } from "../src/vault/provenance";
import { BASE, call, fakeGitHub, Jar, makeEnv, mcp, newCounter, runFlow, stubNetwork, type FakeGitHub } from "./flow";
import { testWriter } from "./helpers";

const SECRET = "test-client-secret-for-hmac-derivation"; // matches vitest.config.ts test binding
let gh: FakeGitHub;

beforeEach(() => {
  gh = fakeGitHub();
  stubNetwork(gh);
});
afterEach(() => vi.unstubAllGlobals());

async function sessionCookie(userId = "1001") {
  return `__Host-ovm-admin=${await createSession(SECRET, userId)}`;
}

async function grantIds(userId = "1001"): Promise<string[]> {
  const list = await (baseEnv as unknown as Env).OAUTH_KV.list({ prefix: `grant:${userId}:` });
  return list.keys.map((k) => k.name.split(":")[2]!).filter(Boolean);
}

describe("/admin sign-in", () => {
  it("shows a sign-in page without a session, never cached or framed", async () => {
    const res = await call(new Request(`${BASE}/admin`), makeEnv(newCounter()));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Sign in with GitHub");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // Pages outside an app's sign-in keep form-action.
    expect(res.headers.get("Content-Security-Policy")).toContain("form-action");
  });

  it("GitHub login with state check and user allowlist; no KV writes", async () => {
    const counter = newCounter();
    const jar = new Jar();
    const login = await call(new Request(`${BASE}/admin/login`), makeEnv(counter));
    jar.take(login);
    const loc = new URL(login.headers.get("Location")!);
    expect(loc.origin).toBe("https://github.com");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${BASE}/admin/callback`);
    expect(loc.searchParams.get("scope")).toBeNull();
    const state = loc.searchParams.get("state")!;

    const wrong = await call(new Request(`${BASE}/admin/callback?code=c&state=nope`, { headers: { Cookie: jar.header() } }), makeEnv(counter));
    expect(wrong.status).toBe(400);

    const ok = await call(new Request(`${BASE}/admin/callback?code=c&state=${state}`, { headers: { Cookie: jar.header() } }), makeEnv(counter));
    expect(ok.status).toBe(303);
    const cookie = ok.headers.getSetCookie().find((c) => c.startsWith("__Host-ovm-admin="))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(counter.put + counter.delete).toBe(0);

    gh.userId = 2002;
    const jar2 = new Jar();
    const login2 = await call(new Request(`${BASE}/admin/login`), makeEnv(counter));
    jar2.take(login2);
    const state2 = new URL(login2.headers.get("Location")!).searchParams.get("state")!;
    const refused = await call(new Request(`${BASE}/admin/callback?code=c&state=${state2}`, { headers: { Cookie: jar2.header() } }), makeEnv(counter));
    expect(refused.status).toBe(403);
    expect(refused.headers.getSetCookie().some((c) => c.startsWith("__Host-ovm-admin="))).toBe(false);
  });

  it("rejects tampered sessions and sessions of users removed from the allowlist", async () => {
    const good = await createSession(SECRET, "1001");
    const tampered = good.replace(/^./, (c) => (c === "e" ? "f" : "e"));
    expect(await readSession(SECRET, tampered)).toBeNull();
    expect(await readSession("other-secret", good)).toBeNull();
    const res = await call(new Request(`${BASE}/admin`, { headers: { Cookie: `__Host-ovm-admin=${tampered}` } }), makeEnv(newCounter()));
    expect(await res.text()).toContain("Sign in with GitHub");
    const removed = await call(new Request(`${BASE}/admin`, { headers: { Cookie: await sessionCookie() } }), makeEnv(newCounter(), { ALLOWED_GITHUB_USER_IDS: "9999" }));
    expect(await removed.text()).toContain("Sign in with GitHub");
    const expired = await readSession(SECRET, await createSession(SECRET, "1001", Date.now() - 2 * 3600_000));
    expect(expired).toBeNull();
  });
});

describe("setup incomplete (live test 2026-12-09: /admin 500 before secrets)", () => {
  it("/admin names the missing settings, never their values, instead of a bare 500", async () => {
    const res = await call(new Request(`${BASE}/admin`), makeEnv(newCounter(), { GITHUB_CLIENT_ID: "", GITHUB_CLIENT_SECRET: undefined, GITHUB_TOKEN: "" }));
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("Setup incomplete");
    for (const name of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_TOKEN"]) expect(html).toContain(name);
    expect(html).not.toContain("ALLOWED_CLIENT_DOMAINS</code>");
    expect(html).not.toContain("octo/test-vault");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("/admin/login, /authorize and /callback show the same page", async () => {
    const env = makeEnv(newCounter(), { ALLOWED_GITHUB_USER_IDS: "octocat" });
    for (const path of ["/admin/login", "/authorize?client_id=https%3A%2F%2Fapp.example%2Foauth%2Fclient.json", "/callback?code=c&state=s"]) {
      const res = await call(new Request(`${BASE}${path}`), env);
      expect(res.status, path).toBe(503);
      expect(await res.text()).toContain("ALLOWED_GITHUB_USER_IDS");
    }
  });
});

describe("/admin dashboard and revoke", () => {
  it("lists grants with write status and recent writes parsed from trailers", async () => {
    await runFlow({ allowWrite: true });
    gh.commits = [
      { sha: "a".repeat(40), html_url: "https://github.com/octo/test-vault/commit/aaa", commit: { message: commitMessage("inbox_append", "inbox/x.md", testWriter()), author: { date: "2026-12-06T15:44:00Z" } } },
      { sha: "b".repeat(40), html_url: "https://github.com/octo/test-vault/commit/bbb", commit: { message: "my own commit", author: { date: "2026-12-06T15:40:00Z" } } },
    ];
    const res = await call(new Request(`${BASE}/admin`, { headers: { Cookie: await sessionCookie() } }), makeEnv(newCounter()));
    const html = await res.text();
    expect(html).toContain("Connected apps");
    expect(html).toContain("Example App");
    expect(html).toContain("<strong>Yes</strong>");
    expect(html).toContain("inbox/x.md");
    expect(html).toContain("inbox_append");
    expect(html).not.toContain("my own commit");
    expect(html).toMatch(/name="csrf" value="[^"]+"/);
  });

  it("revoke requires POST, same origin and a valid CSRF token", async () => {
    const { accessToken } = await runFlow({ allowWrite: false });
    const before = await grantIds();
    // Token format is userId:grantId:secret (library 1.4.0).
    const target = accessToken!.split(":")[1]!;
    expect(before).toContain(target);
    expect((await mcp(accessToken!, "tools/list")).status).toBe(200);
    const cookie = await sessionCookie();
    const session = (await readSession(SECRET, cookie.split("=")[1]!))!;
    const csrf = await csrfToken(SECRET, session);
    const post = (body: Record<string, string>, origin = BASE, ck = cookie, fetchSite?: string) =>
      call(
        new Request(`${BASE}/admin/revoke`, {
          method: "POST",
          headers: {
            Cookie: ck,
            Origin: origin,
            "Content-Type": "application/x-www-form-urlencoded",
            ...(fetchSite ? { "Sec-Fetch-Site": fetchSite } : {}),
          },
          body: new URLSearchParams(body),
        }),
        makeEnv(newCounter()),
      );

    expect((await call(new Request(`${BASE}/admin/revoke?grant_id=${target}`), makeEnv(newCounter()))).status).toBe(404);
    expect((await post({ grant_id: target })).status).toBe(403);
    expect((await post({ grant_id: target, csrf: "forged" })).status).toBe(403);
    expect((await post({ grant_id: target, csrf }, "https://evil.example")).status).toBe(403);
    // A CSRF token from another session does not work.
    const other = (await readSession(SECRET, await createSession(SECRET, "1001")))!;
    expect((await post({ grant_id: target, csrf: await csrfToken(SECRET, other) })).status).toBe(403);
    expect((await post({ grant_id: target, csrf }, BASE, "")).status).toBe(401);
    // Origin "null" (sent by browsers because our pages use Referrer-Policy: no-referrer)
    // falls back to Sec-Fetch-Site: refused unless same-origin.
    expect((await post({ grant_id: target, csrf }, "null")).status).toBe(403);
    expect((await post({ grant_id: target, csrf }, "null", cookie, "cross-site")).status).toBe(403);
    expect(await grantIds()).toContain(target);

    const ok = await post({ grant_id: target, csrf }, "null", cookie, "same-origin");
    expect(ok.status).toBe(303);
    expect(await grantIds()).not.toContain(target);
    // The revoked grant's access token stops working (miniflare KV; real KV may lag up to ~60 s at other edges).
    expect((await mcp(accessToken!, "tools/list")).status).toBe(401);
  });
});
