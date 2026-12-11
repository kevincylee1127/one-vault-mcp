import { env as baseEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, csrfToken, readSession } from "../src/admin/session";
import { checkManualRedirect, listManualClients, MANUAL_CLIENTS_KEY, MAX_MANUAL_CLIENTS } from "../src/auth/manual-clients";
import type { Env } from "../src/config";
import { basicClientId } from "../src/index";
import { s256 } from "../src/auth/github-login";
import { authorizeUrl, BASE, call, fakeGitHub, makeEnv, mcp, newCounter, runFlow, stubNetwork, type FakeGitHub } from "./flow";

const SECRET = "test-client-secret-for-hmac-derivation"; // matches vitest.config.ts test binding
const GEMINI_REDIRECT = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123-vault_example";
const kv = () => (baseEnv as unknown as Env).OAUTH_KV;
let gh: FakeGitHub;

beforeEach(async () => {
  gh = fakeGitHub();
  stubNetwork(gh);
  await kv().delete(MANUAL_CLIENTS_KEY);
});
afterEach(() => vi.unstubAllGlobals());

async function adminPost(path: string, body: Record<string, string>, origin = BASE) {
  const cookie = `__Host-ovm-admin=${await createSession(SECRET, "1001")}`;
  const session = (await readSession(SECRET, cookie.split("=")[1]!))!;
  const csrf = await csrfToken(SECRET, session);
  return call(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, ...body }),
    }),
    makeEnv(newCounter()),
  );
}

async function addGemini(redirect = GEMINI_REDIRECT) {
  const res = await adminPost("/admin/apps/add", { name: "Gemini", redirect_uri: redirect });
  const html = await res.text();
  const clientId = /Client ID<\/th><td><code>([^<]+)</.exec(html)?.[1];
  const clientSecret = /Client secret<\/th><td><code>([^<]+)</.exec(html)?.[1];
  return { res, html, clientId, clientSecret };
}

describe("redirect URI and Basic header parsing", () => {
  it("accepts only exact https URLs that are not this server", () => {
    expect(checkManualRedirect(GEMINI_REDIRECT, BASE).ok).toBe(true);
    expect(checkManualRedirect("http://oauth-redirect.googleusercontent.com/r/x", BASE).ok).toBe(false);
    expect(checkManualRedirect("https://user:pw@example.com/cb", BASE).ok).toBe(false);
    expect(checkManualRedirect("https://example.com/cb#frag", BASE).ok).toBe(false);
    expect(checkManualRedirect(`${BASE}/callback`, BASE).ok).toBe(false);
    expect(checkManualRedirect("javascript:alert(1)", BASE).ok).toBe(false);
    expect(checkManualRedirect("", BASE).ok).toBe(false);
    expect(checkManualRedirect(`https://example.com/${"a".repeat(600)}`, BASE).ok).toBe(false);
  });

  it("reads the client_id from an HTTP Basic header", () => {
    expect(basicClientId(`Basic ${btoa("abc123:secret")}`)).toBe("abc123");
    expect(basicClientId("Bearer x")).toBeNull();
    expect(basicClientId("Basic !!!")).toBeNull();
    expect(basicClientId(null)).toBeNull();
  });
});

describe("apps added by hand on /admin", () => {
  it("creates a confidential client, shows the secret once, records it, audits it", async () => {
    const { res, html, clientId, clientSecret } = await addGemini();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(clientId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(clientSecret!.length).toBeGreaterThanOrEqual(32);
    expect(html).toContain(`${BASE}/mcp`);
    const list = await listManualClients(kv());
    expect(list.map((c) => [c.clientId, c.name, c.redirectUri])).toEqual([[clientId, "Gemini", GEMINI_REDIRECT]]);
    // The library stores only a hash of the secret.
    expect(await kv().get(`client:${clientId}`)).not.toContain(clientSecret!);
    expect([...gh.audit.values()].join("\n")).toMatch(/add_app .*Gemini/);
    // The dashboard lists it but never shows the secret again.
    const cookie = `__Host-ovm-admin=${await createSession(SECRET, "1001")}`;
    const dash = await (await call(new Request(`${BASE}/admin`, { headers: { Cookie: cookie } }), makeEnv(newCounter()))).text();
    expect(dash).toContain("Apps added by hand");
    expect(dash).toContain(clientId!);
    expect(dash).not.toContain(clientSecret!);
  });

  it("refuses bad input, cross-site posts and duplicates", async () => {
    expect((await adminPost("/admin/apps/add", { name: "Gemini", redirect_uri: "http://x.example/cb" })).status).toBe(400);
    expect((await adminPost("/admin/apps/add", { name: "  ", redirect_uri: GEMINI_REDIRECT })).status).toBe(400);
    expect((await adminPost("/admin/apps/add", { name: "Gemini", redirect_uri: GEMINI_REDIRECT }, "https://evil.example")).status).toBe(403);
    expect(await listManualClients(kv())).toHaveLength(0);
    expect((await addGemini()).res.status).toBe(200);
    expect((await addGemini()).res.status).toBe(400);
    expect(await listManualClients(kv())).toHaveLength(1);
  });

  it(`stops at ${MAX_MANUAL_CLIENTS} apps`, async () => {
    for (let i = 0; i < MAX_MANUAL_CLIENTS; i++) expect((await addGemini(`https://app${i}.example/cb`)).res.status).toBe(200);
    expect((await addGemini("https://one-more.example/cb")).res.status).toBe(400);
  });

  it("connects with its secret, through consent and GitHub sign-in, read-only", async () => {
    const { clientId, clientSecret } = await addGemini();
    const flow = await runFlow({ allowWrite: false, clientId: clientId!, redirectUri: GEMINI_REDIRECT, clientSecret: clientSecret! });
    expect(flow.consentHtml).toContain("You added this app by hand");
    expect(flow.accessToken).toBeTruthy();
    const list = await mcp(flow.accessToken!, "tools/list");
    expect(list.status).toBe(200);
    const names = ((list.body.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
    expect(names).toContain("read_note");
    expect(names).not.toContain("commit_edit");
    const grant = await kv().get<{ metadata: { clientName: string; nameVerified: boolean } }>(`grant:1001:${flow.accessToken!.split(":")[1]}`, { type: "json" });
    expect(grant!.metadata).toMatchObject({ clientName: "Gemini", nameVerified: true });
  });

  it("refuses the token exchange without the secret, and a different redirect URI", async () => {
    const { clientId } = await addGemini();
    await expect(runFlow({ allowWrite: false, clientId: clientId!, redirectUri: GEMINI_REDIRECT })).rejects.toThrow(/token 401/);
    const challenge = await s256("v".repeat(50));
    const res = await call(new Request(authorizeUrl(challenge, clientId!, "https://evil.example/cb")), makeEnv(newCounter()));
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("an unknown non-URL client_id is still refused while ENABLE_DCR is off", async () => {
    await addGemini();
    const challenge = await s256("v".repeat(50));
    const res = await call(new Request(authorizeUrl(challenge, "notOnTheList123", GEMINI_REDIRECT)), makeEnv(newCounter()));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("dynamic registration is turned off");
  });

  it("removing the app cuts its connections and its secret", async () => {
    const { clientId, clientSecret } = await addGemini();
    const flow = await runFlow({ allowWrite: false, clientId: clientId!, redirectUri: GEMINI_REDIRECT, clientSecret: clientSecret! });
    expect((await mcp(flow.accessToken!, "tools/list")).status).toBe(200);
    const rm = await adminPost("/admin/apps/remove", { client_id: clientId! });
    expect(rm.status).toBe(303);
    expect(await listManualClients(kv())).toHaveLength(0);
    expect(await kv().get(`client:${clientId}`)).toBeNull();
    expect((await mcp(flow.accessToken!, "tools/list")).status).toBeGreaterThanOrEqual(401);
    expect([...gh.audit.values()].join("\n")).toMatch(/remove_app .*Gemini/);
    const challenge = await s256("v".repeat(50));
    expect((await call(new Request(authorizeUrl(challenge, clientId!, GEMINI_REDIRECT)), makeEnv(newCounter()))).status).toBe(403);
  });
});
