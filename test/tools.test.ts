import { describe, expect, it } from "vitest";
import { ToolError } from "../src/errors";
import { gitBlobSha } from "../src/github/storage";
import type { LogEvent } from "../src/log";
import {
  beginEdit,
  commitEdit,
  getSkill,
  inboxAppend,
  listNotes,
  listSkills,
  readNote,
  searchNotes,
} from "../src/vault/tools";
import { FakeStorage, testConfig, testCtx } from "./helpers";

async function errCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ToolError ? e.code : `other:${String(e)}`;
  }
}

async function vault() {
  const s = new FakeStorage();
  await s.add("notes/a.md", "# A\nhello world");
  await s.add("notes/sub/b.md", "# B");
  await s.add("private/secret.md", "TOP SECRET");
  await s.add("skills/weekly-review.md", "---\nname: weekly-review\n---\nDo it.");
  await s.add("inbox/old.md", "from an AI");
  await s.add("journal/x.md", "outside scope");
  await s.add(".obsidian/workspace.md", "x");
  await s.add("notes/link.md", "../private/secret.md", "symlink", "private/secret.md");
  await s.add("notes/sm", "", "submodule");
  await s.add(
    "skills/_index.json",
    JSON.stringify({
      version: 1,
      generated_at: "2026-12-06T00:00:00Z",
      skills: [
        { name: "weekly-review", description: "Weekly review", path: "skills/weekly-review.md" },
        { name: "evil", description: "points elsewhere", path: "private/secret.md" },
      ],
    }),
  );
  return s;
}

describe("read tools", () => {
  it("read_note returns content + sha", async () => {
    const s = await vault();
    const r = await readNote(testCtx(s), "notes/a.md");
    expect(r.content).toContain("hello");
    expect(r.sha).toBe(await gitBlobSha("# A\nhello world"));
  });

  it("rejects a symlink even though GitHub returns the target file", async () => {
    const s = await vault();
    expect(await errCode(readNote(testCtx(s), "notes/link.md"))).toBe("not_a_file");
    const s2 = await vault();
    await s2.add("notes/link2.md", "x", "symlink", "notes/missing.md");
    expect(await errCode(readNote(testCtx(s2), "notes/link2.md"))).toBe("not_a_file");
  });

  it("refuses blocked and out-of-scope paths without calling GitHub", async () => {
    const s = await vault();
    for (const p of ["private/secret.md", "../private/secret.md", ".obsidian/workspace.md", "journal/x.md", "skills/_index.json"]) {
      expect(await errCode(readNote(testCtx(s), p))).not.toBe("ok");
    }
    expect(s.calls).toEqual([]);
  });

  it("list_notes hides symlinks, submodules, private/, hidden and out-of-scope files", async () => {
    const s = await vault();
    const r = await listNotes(testCtx(s));
    expect(r.paths).toEqual(["inbox/old.md", "notes/a.md", "notes/sub/b.md", "skills/weekly-review.md"]);
    expect((await listNotes(testCtx(s), "notes/sub")).paths).toEqual(["notes/sub/b.md"]);
    s.truncated = true;
    expect(await errCode(listNotes(testCtx(s)))).toBe("tree_truncated");
  });

  it("search_notes filters GitHub results through the path policy", async () => {
    const s = await vault();
    s.searchResults = [
      { path: "private/secret.md", fragments: ["TOP SECRET"] },
      { path: "notes/link.md", fragments: ["symlink"] },
      { path: "journal/x.md", fragments: ["outside"] },
      { path: "notes/a.md", fragments: ["hello world"] },
      { path: ".obsidian/workspace.md", fragments: ["x"] },
    ];
    const r = await searchNotes(testCtx(s), "hello");
    expect(r.results.map((x) => x.path)).toEqual(["notes/a.md"]);
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });

  it("search_notes quotes terms so qualifiers cannot be injected, and matches file names", async () => {
    const s = await vault();
    s.sizeOverride.set("notes/a.md", 10 * 1024 * 1024); // force partial scan -> code search used
    const r = await searchNotes(testCtx(s), 'sub repo:other/repo "b');
    expect(s.calls.find((c) => c.startsWith("search"))).toBe("search sub repo:other/repo b");
    expect(r.results).toEqual([]);
    expect(r.partial).toBe(true);
    const r2 = await searchNotes(testCtx(s), "sub");
    expect(r2.results.map((x) => x.path)).toEqual(["notes/sub/b.md"]);
    expect(await errCode(searchNotes(testCtx(s), "x".repeat(300)))).toBe("invalid_input");
  });

  it("search_notes scans contents itself, never private/inbox-out-of-scope/symlinks", async () => {
    const s = await vault();
    const r = await searchNotes(testCtx(s), "HELLO");
    expect(r.partial).toBe(false);
    expect(r.results).toEqual([{ path: "notes/a.md", fragments: ["# A\nhello world"], match: "content" }]);
    expect(s.calls.some((c) => c.startsWith("search"))).toBe(false); // small vault: no GitHub code search
    expect((await searchNotes(testCtx(s), "secret")).results).toEqual([]);
    expect((await searchNotes(testCtx(s), "outside")).results).toEqual([]);
    expect((await searchNotes(testCtx(s), "hello nothere")).results).toEqual([]);
  });

  it("search_notes content hits come before filename hits and fragments are bounded", async () => {
    const s = await vault();
    await s.add("notes/hello.md", "nothing");
    await s.add("notes/long.md", "x".repeat(5000) + " hello " + "y".repeat(5000));
    const r = await searchNotes(testCtx(s), "hello");
    expect(r.results.map((x) => [x.path, x.match])).toEqual([
      ["notes/a.md", "content"],
      ["notes/long.md", "content"],
      ["notes/hello.md", "filename"],
    ]);
    expect(r.results[1]!.fragments[0]!.length).toBeLessThanOrEqual(300);
  });

  it("list_skills reads the index and drops entries whose path does not match", async () => {
    const s = await vault();
    const r = await listSkills(testCtx(s));
    expect(r.skills).toEqual([{ name: "weekly-review", description: "Weekly review" }]);
    const s2 = new FakeStorage();
    expect(await errCode(listSkills(testCtx(s2)))).toBe("index_missing");
    await s2.add("skills/_index.json", "{not json");
    expect(await errCode(listSkills(testCtx(s2)))).toBe("index_invalid");
  });

  it("get_skill validates the name", async () => {
    const s = await vault();
    expect((await getSkill(testCtx(s), "weekly-review")).content).toContain("Do it");
    expect(await errCode(getSkill(testCtx(s), "../private/secret"))).toBe("invalid_input");
    expect(await errCode(getSkill(testCtx(s), "nope"))).toBe("not_found");
  });
});

describe("write tools", () => {
  it("refuse everything without write permission", async () => {
    const s = await vault();
    const ctx = testCtx(s, { canWrite: false });
    expect(await errCode(inboxAppend(ctx, "hi"))).toBe("no_write_permission");
    expect(await errCode(beginEdit(ctx, "notes/a.md"))).toBe("no_write_permission");
    expect(await errCode(commitEdit(ctx, "notes/a.md", "x", "0".repeat(40)))).toBe("no_write_permission");
    expect(s.commits).toHaveLength(0);
  });

  it("inbox_append creates a server-named file with trailers and author", async () => {
    const s = await vault();
    const r = await inboxAppend(testCtx(s), "a new idea", "My Idea! ../x");
    expect(r.path).toBe("inbox/2026-12-06T154400Z-example-app-my-idea-x-aaaaaa.md");
    const c = s.commits[0]!;
    expect(c.message).toContain("\n\nWritten-by: Example App\nClient-Id: https://app.example/oauth/client.json\nGrant-User: 1001\nTool: inbox_append\n");
    expect(c.author).toEqual({ name: "Example App", email: "app.example@one-vault-mcp.invalid" });
  });

  it("inbox_append never overwrites: retries once with a new name, then gives up", async () => {
    const s = await vault();
    await s.add("inbox/2026-12-06T154400Z-example-app-aaaaaa.md", "existing");
    const r = await inboxAppend(testCtx(s), "second");
    expect(r.path).toBe("inbox/2026-12-06T154400Z-example-app-bbbbbb.md");
    expect(s.files.get("inbox/2026-12-06T154400Z-example-app-aaaaaa.md")!.content).toBe("existing");

    const s2 = await vault();
    await s2.add("inbox/2026-12-06T154400Z-example-app-aaaaaa.md", "one");
    await s2.add("inbox/2026-12-06T154400Z-example-app-bbbbbb.md", "two");
    expect(await errCode(inboxAppend(testCtx(s2), "third"))).toBe("temporary_conflict");
    expect(s2.files.get("inbox/2026-12-06T154400Z-example-app-aaaaaa.md")!.content).toBe("one");
  });

  it("refuses secrets (without echoing them) and oversize content", async () => {
    const s = await vault();
    const logs: LogEvent[] = [];
    const fake = "AKIA" + "Q".repeat(16);
    try {
      await inboxAppend(testCtx(s, { logs }), `my key ${fake}`);
      throw new Error("should fail");
    } catch (e) {
      expect((e as ToolError).code).toBe("secret_detected");
      expect((e as Error).message).not.toContain(fake);
    }
    expect(JSON.stringify(logs)).not.toContain(fake);
    expect(logs[0]!.rule).toBe("aws-access-key-id");
    expect(await errCode(inboxAppend(testCtx(s), "x", `title ${fake}`))).toBe("secret_detected");
    expect(await errCode(inboxAppend(testCtx(s), "x".repeat(256 * 1024 + 1)))).toBe("too_large");
    expect(await errCode(commitEdit(testCtx(s), "notes/a.md", `k ${fake}`, (await s.getFile("notes/a.md"))!.sha))).toBe("secret_detected");
    expect(s.commits).toHaveLength(0);
  });

  it("commit_edit with the current sha writes; a stale sha is a conflict and writes nothing", async () => {
    const s = await vault();
    const ctx = testCtx(s);
    const { sha } = await beginEdit(ctx, "notes/a.md");
    const r = await commitEdit(ctx, "notes/a.md", "# A\nedited", sha);
    expect(r.changed).toBe(true);
    expect(s.commits[0]!.message.startsWith("notes: edit notes/a.md\n\n")).toBe(true);
    expect(s.commits[0]!.message).toContain("Tool: commit_edit");
    expect(await errCode(commitEdit(ctx, "notes/a.md", "# A\nagain", sha))).toBe("conflict");
    expect(s.files.get("notes/a.md")!.content).toBe("# A\nedited");
  });

  it("commit_edit: concurrent edit between check and PUT is a conflict", async () => {
    const s = await vault();
    const { sha } = await beginEdit(testCtx(s), "notes/a.md");
    s.concurrentEditOnNextUpdate = true;
    expect(await errCode(commitEdit(testCtx(s), "notes/a.md", "mine", sha))).toBe("conflict");
    expect(s.files.get("notes/a.md")!.content).toBe("someone else edited this");
  });

  it("commit_edit: a 409 with unchanged sha is retried exactly once", async () => {
    const s = await vault();
    const { sha } = await beginEdit(testCtx(s), "notes/a.md");
    s.spurious409 = 1;
    expect((await commitEdit(testCtx(s), "notes/a.md", "mine", sha)).changed).toBe(true);
    const s2 = await vault();
    const { sha: sha2 } = await beginEdit(testCtx(s2), "notes/a.md");
    s2.spurious409 = 2;
    expect(await errCode(commitEdit(testCtx(s2), "notes/a.md", "mine", sha2))).toBe("temporary_conflict");
    expect(s2.calls.filter((c) => c.startsWith("update"))).toHaveLength(2);
  });

  it("commit_edit: no change → no commit; new files, other folders and symlinks refused", async () => {
    const s = await vault();
    const { sha, content } = await beginEdit(testCtx(s), "notes/a.md");
    expect(await commitEdit(testCtx(s), "notes/a.md", content, sha)).toMatchObject({ changed: false, commit: null });
    expect(await errCode(commitEdit(testCtx(s), "notes/new.md", "x", "0".repeat(40)))).toBe("not_found");
    expect(await errCode(commitEdit(testCtx(s), "skills/weekly-review.md", "x", "0".repeat(40)))).toBe("forbidden_path");
    expect(await errCode(commitEdit(testCtx(s), "inbox/old.md", "x", "0".repeat(40)))).toBe("forbidden_path");
    expect(await errCode(commitEdit(testCtx(s), ".github/workflows/a.md", "x", "0".repeat(40)))).toBe("forbidden_path");
    expect(await errCode(commitEdit(testCtx(s), "notes/link.md", "x", "0".repeat(40)))).toBe("not_a_file");
    expect(await errCode(commitEdit(testCtx(s), "notes/a.md", "x", "not-a-sha"))).toBe("invalid_input");
    expect(s.commits).toHaveLength(0);
    expect([...s.files.keys()]).not.toContain("notes/new.md");
  });

  it("read scope config applies to edits too", async () => {
    const s = await vault();
    const ctx = testCtx(s, { cfg: testConfig({ VAULT_ALLOWED_PREFIXES: "skills/" }) });
    expect(await errCode(beginEdit(ctx, "notes/a.md"))).toBe("forbidden_path");
  });
});
