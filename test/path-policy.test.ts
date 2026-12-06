import { describe, expect, it } from "vitest";
import { DEFAULT_READ_PREFIXES } from "../src/config";
import { ToolError } from "../src/errors";
import {
  assertEditableNote,
  assertInboxPath,
  assertReadableNote,
  isReadableNote,
  normalizeDir,
  skillPath,
} from "../src/vault/path-policy";

const P = [...DEFAULT_READ_PREFIXES];

function code(fn: () => unknown): string {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof ToolError ? e.code : "other";
  }
}

describe("path policy: reads", () => {
  it.each([
    "../notes/a.md",
    "notes/../private/a.md",
    "notes/./a.md",
    "/notes/a.md",
    "C:/notes/a.md",
    "~/notes/a.md",
    "notes\\a.md",
    "notes/%2e%2e/private/a.md",
    "%2e%2e/a.md",
    "notes/a%2fb.md",
    "notes/a\u0000.md",
    "notes/a\n.md",
    "notes/a\u202e.md",
    "notes//a.md",
    "",
    "notes/ a.md",
  ])("rejects malformed path %j", (p) => {
    expect(code(() => assertReadableNote(p, P))).toBe("invalid_path");
  });

  it.each([
    ".git/config.md",
    ".github/workflows/x.md",
    ".obsidian/app.md",
    ".claude/settings.md",
    ".trash/old.md",
    "private/secret.md",
    "PRIVATE/secret.md",
    "notes/.obsidian/x.md",
    "notes/.hidden.md",
  ])("always blocks %s", (p) => {
    expect(code(() => assertReadableNote(p, [...P, "private/", ".github/", "PRIVATE/"]))).toBe("forbidden_path");
  });

  it("refuses non-.md and out-of-scope folders", () => {
    expect(code(() => assertReadableNote("notes/a.txt", P))).toBe("forbidden_path");
    expect(code(() => assertReadableNote("skills/_index.json", P))).toBe("forbidden_path");
    expect(code(() => assertReadableNote("journal/a.md", P))).toBe("forbidden_path");
    expect(code(() => assertReadableNote("README.md", P))).toBe("forbidden_path");
  });

  it("allows skills/, notes/, inbox/ by default (v26: inbox readable)", () => {
    expect(assertReadableNote("skills/a.md", P)).toBe("skills/a.md");
    expect(assertReadableNote("notes/sub/a b.md", P)).toBe("notes/sub/a b.md");
    expect(assertReadableNote("inbox/2026-x.md", P)).toBe("inbox/2026-x.md");
    expect(isReadableNote("inbox/x.md", ["skills/", "notes/"])).toBe(false);
  });

  it("normalises list_notes dir", () => {
    expect(normalizeDir(undefined, P)).toBeNull();
    expect(normalizeDir("notes", P)).toBe("notes/");
    expect(normalizeDir("notes/sub/", P)).toBe("notes/sub/");
    expect(code(() => normalizeDir("private", P))).toBe("forbidden_path");
    expect(code(() => normalizeDir("../", P))).toBe("invalid_path");
    expect(code(() => normalizeDir("journal", P))).toBe("forbidden_path");
  });
});

describe("path policy: writes", () => {
  it("edits only notes/*.md", () => {
    expect(assertEditableNote("notes/a.md")).toBe("notes/a.md");
    for (const p of ["skills/a.md", ".github/workflows/x.yml", "private/a.md", "inbox/a.md", ".gitleaks.toml", ".pre-commit-config.yaml", "notes/a.txt", "notes/../skills/a.md"]) {
      expect(code(() => assertEditableNote(p))).not.toBe("ok");
    }
  });

  it("accepts only server-shaped inbox paths", () => {
    expect(assertInboxPath("inbox/2026-12-06T154400Z-example-app-aaaaaa.md")).toBeTruthy();
    expect(code(() => assertInboxPath("inbox/../notes/a.md"))).not.toBe("ok");
    expect(code(() => assertInboxPath("inbox/Evil Name.md"))).toBe("forbidden_path");
  });

  it("validates skill names", () => {
    expect(skillPath("weekly-review")).toBe("skills/weekly-review.md");
    for (const n of ["../x", "A", "a/b", "", "x".repeat(65), "a.md"]) expect(code(() => skillPath(n))).toBe("invalid_input");
  });
});
