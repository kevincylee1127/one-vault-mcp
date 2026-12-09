import { loadConfig, type Config, type Env } from "../src/config";
import {
  gitBlobSha,
  type Author,
  type CommitInfo,
  type CreateOutcome,
  type RemoteFile,
  type SearchHit,
  type TreeEntry,
  type UpdateOutcome,
  type VaultStorage,
} from "../src/github/storage";
import type { LogEvent } from "../src/log";
import type { ToolContext } from "../src/vault/tools";
import type { Writer } from "../src/vault/provenance";

interface FakeEntry {
  content: string;
  sha: string;
  kind: "file" | "symlink" | "submodule";
  /** For symlinks: the path the link points to (GitHub follows it). */
  target?: string;
}

/** In-memory VaultStorage that imitates the GitHub behaviours we rely on. */
export class FakeStorage implements VaultStorage {
  files = new Map<string, FakeEntry>();
  commits: Array<{ path: string; message: string; author: Author; content: string }> = [];
  searchResults: SearchHit[] = [];
  calls: string[] = [];
  /** Make the next N updateFile calls return a 409 without changing anything. */
  spurious409 = 0;
  /** Change the file's sha right before the next update (simulates a concurrent writer). */
  concurrentEditOnNextUpdate = false;
  truncated = false;
  /** Pretend a file is this many bytes in the tree (to exercise scan limits). */
  sizeOverride = new Map<string, number>();

  async add(path: string, content: string, kind: FakeEntry["kind"] = "file", target?: string) {
    this.files.set(path, { content, sha: await gitBlobSha(content), kind, target });
  }

  async getFile(path: string): Promise<RemoteFile | null> {
    this.calls.push(`get ${path}`);
    const e = this.files.get(path);
    if (!e) return null;
    if (e.kind === "symlink" && e.target) {
      const t = this.files.get(e.target);
      // GitHub Contents API: a symlink to a file returns the TARGET file.
      if (t && t.kind === "file") return { type: "file", path: e.target, sha: t.sha, size: t.content.length, content: t.content };
      return { type: "symlink", path, sha: e.sha, size: 0 };
    }
    if (e.kind === "submodule") return { type: "submodule", path, sha: e.sha, size: 0 };
    return { type: "file", path, sha: e.sha, size: new TextEncoder().encode(e.content).length, content: e.content };
  }

  async getTree(): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    this.calls.push("tree");
    const entries: TreeEntry[] = [...this.files.entries()].map(([path, e]) => ({
      path,
      sha: e.sha,
      type: e.kind === "submodule" ? "commit" : "blob",
      mode: e.kind === "symlink" ? "120000" : e.kind === "submodule" ? "160000" : "100644",
      ...(e.kind === "file" ? { size: this.sizeOverride.get(path) ?? new TextEncoder().encode(e.content).length } : {}),
    }));
    return { entries, truncated: this.truncated };
  }

  async searchCode(terms: string[]): Promise<SearchHit[]> {
    this.calls.push(`search ${terms.join(" ")}`);
    return this.searchResults;
  }

  async getTexts(paths: string[]): Promise<Map<string, string>> {
    this.calls.push(`texts ${paths.length}`);
    const out = new Map<string, string>();
    for (const p of paths) {
      const e = this.files.get(p);
      if (e && e.kind === "file") out.set(p, e.content);
    }
    return out;
  }

  async createFile(path: string, content: string, message: string, author: Author): Promise<CreateOutcome> {
    this.calls.push(`create ${path}`);
    if (this.files.has(path)) return { ok: false, reason: "exists" };
    await this.add(path, content);
    this.commits.push({ path, message, author, content });
    return { ok: true, result: { sha: this.files.get(path)!.sha, commitSha: `c${this.commits.length}` } };
  }

  async updateFile(path: string, content: string, sha: string, message: string, author: Author): Promise<UpdateOutcome> {
    this.calls.push(`update ${path}`);
    if (this.concurrentEditOnNextUpdate) {
      this.concurrentEditOnNextUpdate = false;
      await this.add(path, "someone else edited this");
    }
    if (this.spurious409 > 0) {
      this.spurious409--;
      return { ok: false, reason: "conflict" };
    }
    const e = this.files.get(path);
    if (!e) return { ok: false, reason: "not_found" };
    if (e.sha !== sha) return { ok: false, reason: "conflict" };
    await this.add(path, content);
    this.commits.push({ path, message, author, content });
    return { ok: true, result: { sha: this.files.get(path)!.sha, commitSha: `c${this.commits.length}` } };
  }

  async listCommits(): Promise<CommitInfo[]> {
    return this.commits
      .map((c, i) => ({ sha: `${i}`.padStart(40, "0"), message: c.message, date: "2026-12-06T15:44:00Z", htmlUrl: `https://github.com/octo/test-vault/commit/${i}` }))
      .reverse();
  }
}

export const TEST_CLIENT = "https://app.example/oauth/client.json";

export function testConfig(overrides: Partial<Env> = {}): Config {
  return loadConfig({
    OAUTH_KV: undefined as never,
    GITHUB_TOKEN: "t",
    VAULT_REPO: "octo/test-vault",
    ALLOWED_GITHUB_USER_IDS: "1001",
    ALLOWED_CLIENT_DOMAINS: "app.example",
    ENABLE_WRITES: "true",
    WRITE_CLIENTS: TEST_CLIENT,
    ...overrides,
  });
}

export function testWriter(overrides: Partial<Writer> = {}): Writer {
  return { clientId: TEST_CLIENT, clientName: "Example App", nameVerified: true, userId: "1001", ...overrides };
}

export function testCtx(storage: FakeStorage, opts: { canWrite?: boolean; cfg?: Config; writer?: Writer; logs?: LogEvent[] } = {}): ToolContext {
  const logs = opts.logs ?? [];
  let n = 0;
  return {
    cfg: opts.cfg ?? testConfig(),
    storage,
    writer: opts.writer ?? testWriter(),
    canWrite: () => opts.canWrite ?? true,
    log: (e) => logs.push(e),
    now: () => new Date("2026-12-06T15:44:00.000Z"),
    randomHex: () => ["aaaaaa", "bbbbbb", "cccccc"][n++ % 3]!,
  };
}
