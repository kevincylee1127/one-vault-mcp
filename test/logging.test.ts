import { describe, expect, it, vi } from "vitest";
import { missingSettings, type Env } from "../src/config";
import { consoleLogger, formatLogLine, redactSecrets, redactUrl } from "../src/log";
import wranglerConfig from "../wrangler.jsonc?raw";

describe("log redaction (live test 2026-12-09: /callback code in logs)", () => {
  it("redacts OAuth code and state in callback URLs", () => {
    const line = redactSecrets("GET https://w.example/callback?code=abc123&state=xyz789");
    expect(line).not.toContain("abc123");
    expect(line).not.toContain("xyz789");
    expect(line).toContain("code=REDACTED");
    expect(redactSecrets("/admin/callback?state=s1&code=c1")).toBe("/admin/callback?state=REDACTED&code=REDACTED");
    expect(redactSecrets("refresh_token=r1 access_token=a1 code_verifier=v1")).not.toMatch(/r1|a1|v1/);
  });

  it("leaves ordinary text alone", () => {
    expect(redactSecrets("invalid_grant:code expired")).toBe("invalid_grant:code expired");
    expect(redactSecrets("error_code=42")).toBe("error_code=42");
  });

  it("redactUrl drops the whole query string", () => {
    expect(redactUrl("https://w.example/admin/callback?code=c&state=s")).toBe("https://w.example/admin/callback?REDACTED");
    expect(redactUrl("https://w.example/mcp")).toBe("https://w.example/mcp");
  });

  it("every string field of a log event is redacted before console.log", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleLogger({ event: "oauth_error", result: "invalid_request:https://w.example/callback?code=leak1&state=leak2", status: 400 });
    const out = String(spy.mock.calls[0]?.[0]);
    spy.mockRestore();
    expect(out).not.toContain("leak1");
    expect(out).not.toContain("leak2");
    expect(JSON.parse(formatLogLine({ event: "x", result: "ok" })).result).toBe("ok");
  });

  it("wrangler.jsonc asks Cloudflare to strip query strings from its request logs", () => {
    expect(wranglerConfig).toMatch(/"redact_query_string"\s*:\s*true/);
  });
});

describe("missingSettings", () => {
  const full: Env = {
    OAUTH_KV: {} as KVNamespace,
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret-value-123",
    GITHUB_TOKEN: "tok-value-456",
    VAULT_REPO: "octo/vault",
    ALLOWED_GITHUB_USER_IDS: "1001",
    ALLOWED_CLIENT_DOMAINS: "claude.ai",
  };
  it("is empty when everything required is set", () => {
    expect(missingSettings(full)).toEqual([]);
  });
  it("names each missing or malformed setting", () => {
    const names = missingSettings({ ...full, GITHUB_CLIENT_ID: "", GITHUB_TOKEN: undefined, VAULT_REPO: "https://github.com/octo/vault", ALLOWED_GITHUB_USER_IDS: "octocat" }).map((m) => m.name);
    expect(names).toEqual(["GITHUB_CLIENT_ID", "GITHUB_TOKEN", "VAULT_REPO", "ALLOWED_GITHUB_USER_IDS"]);
  });
});
