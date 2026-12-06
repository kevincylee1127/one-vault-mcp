import { describe, expect, it } from "vitest";
import { authorEmail, commitMessage, displayName, parseTrailers, sanitizeOneLine } from "../src/vault/provenance";
import { findSecret } from "../src/vault/secrets";
import { TEST_CLIENT, testWriter } from "./helpers";

// Fake credentials assembled at runtime so this file itself never contains a
// scannable secret (gitleaks would rightly flag literal ones).
const r = (n: number, ch = "A") => ch.repeat(n);
const FAKES: Record<string, string> = {
  "github-pat-classic": "ghp_" + r(36, "a1"),
  "github-pat-fine-grained": "github_pat_" + r(30, "B"),
  "aws-access-key-id": "AKIA" + r(16, "Q"),
  "anthropic-api-key": "sk-ant-" + r(30, "x"),
  "openai-api-key": "sk-proj-" + r(40, "y"),
  "slack-token": "xoxb-" + r(20, "1"),
  "google-api-key": "AIza" + r(35, "z"),
  "private-key": "-----BEGIN " + "RSA PRIVATE KEY-----",
};

describe("secret regex", () => {
  for (const [id, value] of Object.entries(FAKES)) {
    it(`detects ${id}`, () => {
      expect(findSecret(`some note\nkey = ${value}\nmore`)?.id).toBe(id);
    });
  }
  it("does not flag ordinary text", () => {
    expect(findSecret("Meeting notes: ask-ant about sk-8 skates; AKIA is a name. ghp is fine.")).toBeNull();
    expect(findSecret("# Weekly review\n- ship v0.1.0\n- github_pat docs")).toBeNull();
  });
  it("is fast on adversarial input", () => {
    const big = "sk-".repeat(80_000) + "ghp_".repeat(20_000);
    const t = Date.now();
    findSecret(big);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe("provenance", () => {
  it("strips newlines/control chars and truncates the client name", () => {
    const evil = "Evil\nClient-Id: https://claude.ai/fake\r\nTool: x\u0000\u2028\u202e" + "y".repeat(100);
    const s = sanitizeOneLine(evil);
    expect(s).not.toMatch(/[\n\r\u0000\u2028\u202e]/);
    expect(Array.from(s).length).toBeLessThanOrEqual(64);
  });

  it("builds a server-only commit message with exactly four trailers", () => {
    const msg = commitMessage("inbox_append", "inbox/a.md", testWriter({ clientName: "Evil\nClient-Id: forged" }));
    const lines = msg.trimEnd().split("\n");
    expect(lines[0]).toBe("inbox: add inbox/a.md");
    expect(lines.filter((l) => /^(Written-by|Client-Id|Grant-User|Tool): /.test(l))).toHaveLength(4);
    expect(lines.filter((l) => l.startsWith("Client-Id: "))).toEqual([`Client-Id: ${TEST_CLIENT}`]);
    const parsed = parseTrailers(msg)!;
    expect(parsed.clientId).toBe(TEST_CLIENT);
    expect(parsed.tool).toBe("inbox_append");
    expect(parsed.path).toBe("inbox/a.md");
    expect(parsed.writtenBy).toBe("Evil Client-Id: forged");
  });

  it("marks DCR names unverified and uses a non-deliverable author email", () => {
    expect(displayName(testWriter({ nameVerified: false }))).toBe("Example App (unverified name)");
    expect(authorEmail(testWriter())).toBe("app.example@one-vault-mcp.invalid");
    expect(authorEmail(testWriter({ clientId: "abc123" }))).toBe("dcr-client@one-vault-mcp.invalid");
  });

  it("ignores commits without all four trailers", () => {
    expect(parseTrailers("fix typo\n\nWritten-by: me")).toBeNull();
  });
});
