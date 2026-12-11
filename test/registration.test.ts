import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkGoogleRegistration, isGoogleRedirectUri } from "../src/auth/registration";
import { loadConfig } from "../src/config";
import { checkClient } from "../src/auth/policy";
import { BASE, call, fakeGitHub, makeEnv, newCounter, stubNetwork } from "./flow";
import { testConfig } from "./helpers";

const GOOGLE = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-3a51e9648e02d4cdfefa1aa2";

beforeEach(() => {
  stubNetwork(fakeGitHub());
});
afterEach(() => vi.unstubAllGlobals());

function register(env: ReturnType<typeof makeEnv>, body: unknown) {
  return call(
    new Request(`${BASE}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    env,
  );
}

describe("ENABLE_DCR modes", () => {
  it("parses off / true / google", () => {
    expect(testConfig({ ENABLE_DCR: "false" }).dcrMode).toBe("off");
    expect(testConfig({ ENABLE_DCR: "true" }).dcrMode).toBe("open");
    expect(testConfig({ ENABLE_DCR: "Google" }).dcrMode).toBe("google");
    expect(testConfig({ ENABLE_DCR: "yes" }).dcrMode).toBe("off");
    expect(checkClient("abc", testConfig({ ENABLE_DCR: "google" })).allowed).toBe(true);
  });
});

describe("Google redirect URIs", () => {
  it("accepts all six documented forms", () => {
    for (const host of ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"])
      for (const p of ["r", "a"]) expect(isGoogleRedirectUri(`https://${host}.googleusercontent.com/${p}/proj_1`)).toBe(true);
  });
  it("refuses look-alikes", () => {
    for (const u of [
      "http://oauth-redirect.googleusercontent.com/r/x",
      "https://oauth-redirect.googleusercontent.com.evil.example/r/x",
      "https://evil.googleusercontent.com/r/x",
      "https://oauth-redirect.googleusercontent.com/r/x/../../y",
      "https://oauth-redirect.googleusercontent.com/r/x?next=https://evil.example",
      "https://oauth-redirect.googleusercontent.com/z/x",
      "https://oauth-redirect.googleusercontent.com/r/",
    ])
      expect(isGoogleRedirectUri(u)).toBe(false);
  });
  it("needs every URI to match", () => {
    expect(checkGoogleRegistration(JSON.stringify({ redirect_uris: [GOOGLE] })).ok).toBe(true);
    expect(checkGoogleRegistration(JSON.stringify({ redirect_uris: [GOOGLE, "https://evil.example/cb"] })).ok).toBe(false);
    expect(checkGoogleRegistration(JSON.stringify({ redirect_uris: [] })).ok).toBe(false);
    expect(checkGoogleRegistration("not json").ok).toBe(false);
    expect(checkGoogleRegistration("x".repeat(9000)).ok).toBe(false);
  });
});

describe("/oauth/register", () => {
  it("off: not advertised, no route", async () => {
    const env = makeEnv(newCounter(), { ENABLE_DCR: "false" });
    const meta = await (await call(new Request(`${BASE}/.well-known/oauth-authorization-server`), env)).json<Record<string, unknown>>();
    expect(meta.registration_endpoint).toBeUndefined();
    const res = await register(env, { redirect_uris: [GOOGLE] });
    expect(res.status).not.toBe(201);
  });
  it("google: advertised; Google redirect registers, others refused before any KV write", async () => {
    const counter = newCounter();
    const env = makeEnv(counter, { ENABLE_DCR: "google" });
    const meta = await (await call(new Request(`${BASE}/.well-known/oauth-authorization-server`), env)).json<Record<string, unknown>>();
    expect(meta.registration_endpoint).toBe(`${BASE}/oauth/register`);

    const before = counter.put;
    const bad = await register(env, { redirect_uris: ["https://evil.example/cb"], client_name: "x" });
    expect(bad.status).toBe(400);
    expect((await bad.json<{ error: string }>()).error).toBe("invalid_redirect_uri");
    expect(counter.put).toBe(before);

    const ok = await register(env, { redirect_uris: [GOOGLE], client_name: "Gemini", token_endpoint_auth_method: "client_secret_basic" });
    expect(ok.status).toBe(201);
    const body = await ok.json<{ client_id: string; redirect_uris: string[] }>();
    expect(body.redirect_uris).toEqual([GOOGLE]);
    expect(checkClient(body.client_id, loadConfig(env)).allowed).toBe(true);
  });
});
