import { Buffer } from "node:buffer";
import { ToolError } from "../errors";

/**
 * VaultStorage: the only code that talks to the vault repo. Always the
 * repo's default branch (no ref parameter anywhere, design §3 / v19).
 * The PAT is sent only to api.github.com and never logged or returned.
 */

export interface RemoteFile {
  type: string; // "file" | "symlink" | "submodule" | "dir"
  path: string;
  sha: string;
  size: number;
  /** Decoded UTF-8 text; undefined when GitHub did not inline it (over 1 MB). */
  content?: string;
}

export interface TreeEntry {
  path: string;
  mode: string; // 100644, 100755, 120000 (symlink), 160000 (submodule), 040000 (tree)
  type: string; // blob | tree | commit
  sha: string;
  /** Blob size in bytes (GitHub includes it for blobs in a recursive tree). */
  size?: number;
}

export interface SearchHit {
  path: string;
  fragments: string[];
}

export interface Author {
  name: string;
  email: string;
}

export interface WriteResult {
  sha: string;
  commitSha: string;
  commitUrl?: string;
}

export interface CommitInfo {
  sha: string;
  message: string;
  date: string;
  htmlUrl: string;
}

export type CreateOutcome = { ok: true; result: WriteResult } | { ok: false; reason: "exists" | "conflict" };
export type UpdateOutcome = { ok: true; result: WriteResult } | { ok: false; reason: "conflict" | "not_found" };

export interface VaultStorage {
  getFile(path: string): Promise<RemoteFile | null>;
  getTree(): Promise<{ entries: TreeEntry[]; truncated: boolean }>;
  searchCode(terms: string[]): Promise<SearchHit[]>;
  /** Text of many files in one or a few requests; binary/missing files are left out. */
  getTexts(paths: string[]): Promise<Map<string, string>>;
  createFile(path: string, content: string, message: string, author: Author): Promise<CreateOutcome>;
  updateFile(path: string, content: string, sha: string, message: string, author: Author): Promise<UpdateOutcome>;
  listCommits(limit: number): Promise<CommitInfo[]>;
}

const API = "https://api.github.com";
const GRAPHQL_BATCH = 100;

export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

// Native base64 via node:buffer (nodejs_compat is already required). The
// previous pure-JS btoa/atob loops cost ~9 ms CPU for a 250 KB write and
// ~4.5 ms for a 900 KB read in the 2026-12-07 local benchmark, a large share of
// the Free plan's 10 ms (self-test 2026-12-07, finding P1).
export function utf8ToBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

export function base64ToUtf8(b64: string): string {
  // GitHub wraps base64 at 60 columns; Buffer ignores the whitespace.
  return Buffer.from(b64, "base64").toString("utf8");
}

/** Git blob SHA-1 of a UTF-8 string, used to detect "no change" without a request. */
export async function gitBlobSha(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`blob ${body.length}\0`);
  const buf = new Uint8Array(header.length + body.length);
  buf.set(header, 0);
  buf.set(body, header.length);
  const digest = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function isRateLimited(res: Response): Promise<boolean> {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.get("retry-after")) return true;
  const text = await res.clone().text().catch(() => "");
  return /rate limit/i.test(text);
}

export class GitHubStorage implements VaultStorage {
  constructor(
    private readonly token: string,
    private readonly repo: string,
    // Wrap the global: workerd throws "Illegal invocation" when fetch is
    // called as a method of another object (this.fetcher(...)).
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    if (!token || !repo) throw new ToolError("not_configured", "The server is missing GITHUB_TOKEN or VAULT_REPO.");
  }

  private async call(path: string, init: RequestInit = {}, accept = "application/vnd.github+json"): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    headers.set("Accept", accept);
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    headers.set("User-Agent", "one-vault-mcp");
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await this.fetcher(`${API}${path}`, { ...init, headers });
    if (await isRateLimited(res)) {
      // Never retried automatically (design A.3 rule 8).
      throw new ToolError("rate_limited", "GitHub rate limit reached. Try again later.");
    }
    return res;
  }

  private fail(res: Response, what: string): never {
    // Status only; GitHub's body could echo request data.
    throw new ToolError("upstream_error", `GitHub returned ${res.status} for ${what}.`);
  }

  async getFile(path: string): Promise<RemoteFile | null> {
    const res = await this.call(`/repos/${this.repo}/contents/${encodePath(path)}`);
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res, "a file read");
    const data = (await res.json()) as unknown;
    if (Array.isArray(data)) return { type: "dir", path, sha: "", size: 0 };
    const obj = data as { type?: string; path?: string; sha?: string; size?: number; content?: string; encoding?: string };
    const file: RemoteFile = {
      type: String(obj.type ?? ""),
      path: String(obj.path ?? ""),
      sha: String(obj.sha ?? ""),
      size: Number(obj.size ?? 0),
    };
    if (obj.type === "file" && obj.encoding === "base64" && typeof obj.content === "string") {
      file.content = base64ToUtf8(obj.content);
    }
    return file;
  }

  async getTree(): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    // Default branch name: not hardcoded (design §4.2). One extra request.
    const repoRes = await this.call(`/repos/${this.repo}`);
    if (!repoRes.ok) this.fail(repoRes, "the repository");
    const repo = (await repoRes.json()) as { default_branch?: string };
    const branch = repo.default_branch;
    if (!branch) throw new ToolError("upstream_error", "Could not determine the default branch.");
    const res = await this.call(`/repos/${this.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (!res.ok) this.fail(res, "the file tree");
    const data = (await res.json()) as { tree?: TreeEntry[]; truncated?: boolean };
    return { entries: Array.isArray(data.tree) ? data.tree : [], truncated: Boolean(data.truncated) };
  }

  async searchCode(terms: string[]): Promise<SearchHit[]> {
    // Each term is quoted so the AI cannot add qualifiers (repo:, path:, ...).
    const q = `${terms.map((t) => `"${t}"`).join(" ")} repo:${this.repo}`;
    const res = await this.call(
      `/search/code?q=${encodeURIComponent(q)}&per_page=30`,
      {},
      "application/vnd.github.text-match+json",
    );
    if (res.status === 422) return [];
    if (!res.ok) this.fail(res, "code search");
    const data = (await res.json()) as { items?: Array<{ path?: string; text_matches?: Array<{ fragment?: string }> }> };
    return (data.items ?? []).map((item) => ({
      path: String(item.path ?? ""),
      fragments: (item.text_matches ?? []).map((m) => String(m.fragment ?? "")).filter(Boolean),
    }));
  }

  async getTexts(paths: string[]): Promise<Map<string, string>> {
    // GitHub GraphQL: one request per batch of files, instead of one REST call
    // per file (Workers Free allows 50 subrequests per request). Paths go in
    // as variables, never into the query text.
    const out = new Map<string, string>();
    const [owner = "", name = ""] = this.repo.split("/");
    for (let i = 0; i < paths.length; i += GRAPHQL_BATCH) {
      const batch = paths.slice(i, i + GRAPHQL_BATCH);
      const vars: Record<string, string> = { owner, name };
      const decl = ["$owner: String!", "$name: String!"];
      const fields: string[] = [];
      batch.forEach((path, j) => {
        vars[`e${j}`] = `HEAD:${path}`;
        decl.push(`$e${j}: String!`);
        fields.push(`f${j}: object(expression: $e${j}) { ... on Blob { text isBinary isTruncated } }`);
      });
      const query = `query(${decl.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`;
      const res = await this.call(`/graphql`, { method: "POST", body: JSON.stringify({ query, variables: vars }) });
      if (!res.ok) this.fail(res, "file contents");
      const data = (await res.json()) as { data?: { repository?: Record<string, { text?: string | null; isBinary?: boolean; isTruncated?: boolean } | null> | null } };
      const repo = data.data?.repository;
      if (!repo) throw new ToolError("upstream_error", "GitHub returned no repository for file contents.");
      batch.forEach((path, j) => {
        const blob = repo[`f${j}`];
        if (blob && !blob.isBinary && !blob.isTruncated && typeof blob.text === "string") out.set(path, blob.text);
      });
    }
    return out;
  }

  async createFile(path: string, content: string, message: string, author: Author): Promise<CreateOutcome> {
    // No sha: GitHub refuses when the file already exists, so "create only"
    // is enforced on GitHub's side (design §4.3).
    const res = await this.call(`/repos/${this.repo}/contents/${encodePath(path)}`, {
      method: "PUT",
      body: JSON.stringify({ message, content: utf8ToBase64(content), author }),
    });
    if (res.status === 201 || res.status === 200) {
      // 200 would mean an existing file was replaced, which must not happen
      // without a sha. Treat it as a hard error so it is noticed.
      if (res.status === 200) throw new ToolError("upstream_error", "GitHub reported an update where a create was expected.");
      return { ok: true, result: await writeResult(res) };
    }
    if (res.status === 422) {
      // Only GitHub's `"sha" wasn't supplied` answer means "a file is already
      // there". Any other 422 (e.g. a refused author email, a validation error)
      // is a real failure and must not be retried under a new name (self-test
      // 2026-12-07, bug B1).
      const text = await res.text().catch(() => "");
      if (/\bsha\b/i.test(text)) return { ok: false, reason: "exists" };
      this.fail(res, "a file create");
    }
    if (res.status === 409) return { ok: false, reason: "conflict" };
    this.fail(res, "a file create");
  }

  async updateFile(path: string, content: string, sha: string, message: string, author: Author): Promise<UpdateOutcome> {
    const res = await this.call(`/repos/${this.repo}/contents/${encodePath(path)}`, {
      method: "PUT",
      body: JSON.stringify({ message, content: utf8ToBase64(content), sha, author }),
    });
    if (res.status === 200) return { ok: true, result: await writeResult(res) };
    if (res.status === 409) return { ok: false, reason: "conflict" };
    if (res.status === 404) return { ok: false, reason: "not_found" };
    if (res.status === 422) {
      const text = await res.text().catch(() => "");
      if (/sha/i.test(text)) return { ok: false, reason: "conflict" };
    }
    this.fail(res, "a file update");
  }

  async listCommits(limit: number): Promise<CommitInfo[]> {
    const res = await this.call(`/repos/${this.repo}/commits?per_page=${Math.min(Math.max(limit, 1), 100)}`);
    if (!res.ok) this.fail(res, "the commit list");
    const data = (await res.json()) as Array<{ sha?: string; html_url?: string; commit?: { message?: string; author?: { date?: string } } }>;
    return (Array.isArray(data) ? data : []).map((c) => ({
      sha: String(c.sha ?? ""),
      message: String(c.commit?.message ?? ""),
      date: String(c.commit?.author?.date ?? ""),
      htmlUrl: String(c.html_url ?? ""),
    }));
  }
}

async function writeResult(res: Response): Promise<WriteResult> {
  const data = (await res.json()) as { content?: { sha?: string }; commit?: { sha?: string; html_url?: string } };
  return {
    sha: String(data.content?.sha ?? ""),
    commitSha: String(data.commit?.sha ?? ""),
    commitUrl: data.commit?.html_url,
  };
}
