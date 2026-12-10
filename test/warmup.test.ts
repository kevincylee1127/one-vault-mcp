import { describe, expect, it } from "vitest";
import { WARMED_UP } from "../src/index";
import { S } from "../src/mcp";
import { warmUp } from "../src/warmup";

describe("isolate warm-up (Workers Free CPU)", () => {
  it("ran at module scope without hitting a disallowed global-scope operation", () => {
    expect(WARMED_UP).toBe(true);
  });

  it("is idempotent", () => {
    expect(warmUp()).toBe(true);
    expect(warmUp()).toBe(true);
  });

  it("tool schemas are shared module constants that still validate", () => {
    expect(S.getSkill.safeParse({ name: "daily-review" }).success).toBe(true);
    expect(S.getSkill.safeParse({ name: "../x" }).success).toBe(false);
    expect(S.commitEdit.safeParse({ path: "notes/a.md", content: "x", sha: "a".repeat(40) }).success).toBe(true);
    expect(S.commitEdit.safeParse({ path: "notes/a.md", content: "x", sha: "zz" }).success).toBe(false);
  });
});
