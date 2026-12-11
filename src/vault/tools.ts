import { z } from "zod";
import type { Config } from "../config";
import { ToolError } from "../errors";
import type { Logger } from "../log";
import { gitBlobSha, type RemoteFile, type SearchHit, type TreeEntry, type VaultStorage } from "../github/storage";
import {
  assertEditableNote,
  assertInboxPath,
  assertReadableNote,
  INBOX_PREFIX,
  isReadableNote,
  normalizeDir,
  SKILL_NAME_RE,
  SKILLS_INDEX_PATH,
  skillPath,
} from "./path-policy";
import { authorEmail, cimdHost, commitMessage, displayName, sanitizeOneLine, slugify, type Writer } from "./provenance";
import { findSecret } from "./secrets";

/** Limits (design §4.2, §4.3, audit C1). */
export const MAX_READ_BYTES = 1024 * 1024;
export const MAX_WRITE_BYTES = 256 * 1024;
export const MAX_TITLE_CHARS = 120;
export const MAX_QUERY_CHARS = 256;
export const MAX_QUERY_TERMS = 8;
export const MAX_SEARCH_RESULTS = 30;
export const MAX_LIST_RESULTS = 2000;
const MAX_FRAGMENTS_PER_HIT = 3;
const MAX_FRAGMENT_CHARS = 300;
/** Server-side content scan (GitHub's REST code search often misses private repos). */
export const SCAN_MAX_FILES = 300;
export const SCAN_MAX_FILE_BYTES = 100 * 1024;
export const SCAN_MAX_TOTAL_BYTES = 1024 * 1024;
const SCAN_EXTENSIONS = /\.(md|markdown|txt)$/i;
const FRAGMENT_RADIUS = 120;

export interface ToolContext {
  cfg: Config;
  storage: VaultStorage;
  writer: Writer;
  /** Re-evaluated on every write call (design A.2). */
  canWrite: () => boolean;
  log: Logger;
  now?: () => Date;
  randomHex?: (n: number) => string;
}

const FILE_MODES = new Set(["100644", "100755"]);

function defaultRandomHex(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(n / 2)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, n);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Read one file and make sure it is really the file that was asked for.
 * GitHub's Contents API follows a symlink to a regular file and returns the
 * target, so a symlink is detected by type !== "file" or a different path
 * (design §4.1, final review H3).
 */
async function readVerified(ctx: ToolContext, path: string): Promise<RemoteFile & { content: string }> {
  const file = await ctx.storage.getFile(path);
  if (!file) throw new ToolError("not_found", "No such file.");
  if (file.type !== "file" || file.path !== path) {
    throw new ToolError("not_a_file", "This path is not a regular file (symlinks and folders are refused).");
  }
  if (file.size > MAX_READ_BYTES || file.content === undefined) {
    throw new ToolError("too_large", "This file is larger than 1 MB and cannot be read.");
  }
  return file as RemoteFile & { content: string };
}

// ---------------------------------------------------------------- read tools

const SkillsIndexSchema = z.object({
  version: z.literal(1),
  generated_at: z.string(),
  skills: z.array(
    z.object({
      name: z.string().regex(SKILL_NAME_RE),
      description: z.string().max(1000),
      path: z.string(),
    }),
  ),
});

export async function listSkills(ctx: ToolContext) {
  if (!ctx.cfg.readPrefixes.some((p) => p === "skills/")) {
    throw new ToolError("forbidden_path", "skills/ is not in the readable folders.");
  }
  const file = await ctx.storage.getFile(SKILLS_INDEX_PATH);
  if (!file) throw new ToolError("index_missing", "skills/_index.json does not exist. Run the skills-index workflow.");
  if (file.type !== "file" || file.path !== SKILLS_INDEX_PATH || file.content === undefined) {
    throw new ToolError("index_invalid", "skills/_index.json is not a regular file.");
  }
  let parsed: z.infer<typeof SkillsIndexSchema>;
  try {
    parsed = SkillsIndexSchema.parse(JSON.parse(file.content));
  } catch {
    throw new ToolError("index_invalid", "skills/_index.json is not a valid version 1 index.");
  }
  const skills = parsed.skills
    .filter((s) => s.path === `skills/${s.name}.md`)
    .map((s) => ({ name: s.name, description: sanitizeOneLine(s.description, 500) }));
  return { generated_at: parsed.generated_at, skills };
}

export async function getSkill(ctx: ToolContext, name: unknown) {
  const path = skillPath(name);
  assertReadableNote(path, ctx.cfg.readPrefixes);
  const file = await readVerified(ctx, path).catch((e) => {
    if (e instanceof ToolError && e.code === "not_found") throw new ToolError("not_found", "No skill with that name.");
    throw e;
  });
  return { name, path, content: file.content, sha: file.sha };
}

export async function readNote(ctx: ToolContext, rawPath: unknown) {
  const path = assertReadableNote(rawPath, ctx.cfg.readPrefixes);
  const file = await readVerified(ctx, path);
  return { path, content: file.content, sha: file.sha };
}

function visibleFiles(entries: TreeEntry[], readPrefixes: readonly string[]): TreeEntry[] {
  // Symlinks (120000) and submodules (160000) are never listed.
  return entries.filter((e) => e.type === "blob" && FILE_MODES.has(e.mode) && isReadableNote(e.path, readPrefixes));
}

export async function listNotes(ctx: ToolContext, dir?: unknown) {
  const prefix = normalizeDir(dir, ctx.cfg.readPrefixes);
  const { entries, truncated } = await ctx.storage.getTree();
  if (truncated) throw new ToolError("tree_truncated", "The vault is too large to list in one request.");
  let paths = visibleFiles(entries, ctx.cfg.readPrefixes).map((e) => e.path);
  if (prefix) paths = paths.filter((p) => p.startsWith(prefix));
  paths.sort();
  const limited = paths.length > MAX_LIST_RESULTS;
  return { paths: paths.slice(0, MAX_LIST_RESULTS), truncated: limited };
}

export function parseQuery(query: unknown): string[] {
  if (typeof query !== "string") throw new ToolError("invalid_input", "query must be a string.");
  if (query.length === 0 || query.length > MAX_QUERY_CHARS) {
    throw new ToolError("invalid_input", `query must be 1-${MAX_QUERY_CHARS} characters.`);
  }
  const terms = query
    .replace(/[\u0000-\u001f\u007f"\\]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, MAX_QUERY_TERMS);
  if (terms.length === 0) throw new ToolError("invalid_input", "query has no searchable words.");
  return terms;
}

function pickScanFiles(entries: TreeEntry[]): { paths: string[]; skipped: boolean } {
  const paths: string[] = [];
  let total = 0;
  let skipped = false;
  for (const e of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    if (!SCAN_EXTENSIONS.test(e.path)) continue;
    const size = e.size ?? SCAN_MAX_FILE_BYTES + 1;
    if (size > SCAN_MAX_FILE_BYTES || paths.length >= SCAN_MAX_FILES || total + size > SCAN_MAX_TOTAL_BYTES) {
      skipped = true;
      continue;
    }
    paths.push(e.path);
    total += size;
  }
  return { paths, skipped };
}

function fragmentAround(text: string, lowered: string, term: string): string {
  const at = lowered.indexOf(term);
  const start = Math.max(0, at - FRAGMENT_RADIUS);
  const end = Math.min(text.length, at + term.length + FRAGMENT_RADIUS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export async function searchNotes(ctx: ToolContext, query: unknown) {
  const terms = parseQuery(query);
  const lowered = terms.map((t) => t.toLowerCase());
  const tree = await ctx.storage.getTree();
  // The tree is the source of truth for what exists and is a regular file;
  // every result must pass the same policy (audit B1).
  const visible = visibleFiles(tree.entries, ctx.cfg.readPrefixes);
  const allowed = new Set(visible.map((e) => e.path));
  const scan = pickScanFiles(visible);
  const partial = scan.skipped || tree.truncated;
  // Scan small text files ourselves; GitHub code search only covers what the
  // scan had to skip (it often returns nothing for private repos).
  const [texts, hits] = await Promise.all([
    ctx.storage.getTexts(scan.paths),
    partial ? ctx.storage.searchCode(terms) : Promise.resolve([] as SearchHit[]),
  ]);
  const results = new Map<string, { path: string; fragments: string[]; match: "content" | "filename" }>();
  for (const [path, text] of texts) {
    if (!allowed.has(path)) continue;
    const low = text.toLowerCase();
    if (!lowered.every((t) => low.includes(t))) continue;
    const fragments = lowered.slice(0, MAX_FRAGMENTS_PER_HIT).map((t) => fragmentAround(text, low, t).slice(0, MAX_FRAGMENT_CHARS));
    results.set(path, { path, fragments: [...new Set(fragments)], match: "content" });
  }
  for (const hit of hits) {
    if (results.has(hit.path) || !allowed.has(hit.path) || !isReadableNote(hit.path, ctx.cfg.readPrefixes)) continue;
    results.set(hit.path, {
      path: hit.path,
      fragments: hit.fragments.slice(0, MAX_FRAGMENTS_PER_HIT).map((f) => f.slice(0, MAX_FRAGMENT_CHARS)),
      match: "content",
    });
  }
  for (const path of allowed) {
    if (results.has(path)) continue;
    const name = path.toLowerCase();
    if (lowered.every((t) => name.includes(t))) results.set(path, { path, fragments: [], match: "filename" });
  }
  const sorted = [...results.values()].sort((a, b) => (a.match === b.match ? a.path.localeCompare(b.path) : a.match === "content" ? -1 : 1));
  return { results: sorted.slice(0, MAX_SEARCH_RESULTS), partial };
}

// --------------------------------------------------------------- write tools

function assertWriteAllowed(ctx: ToolContext): void {
  if (!ctx.canWrite()) throw new ToolError("no_write_permission", "This connection does not have write access.");
}

function checkContent(ctx: ToolContext, tool: string, content: unknown, extra: string[] = []): string {
  if (typeof content !== "string") throw new ToolError("invalid_input", "content must be a string.");
  if (content.length === 0) throw new ToolError("invalid_input", "content is empty.");
  if (byteLength(content) > MAX_WRITE_BYTES) throw new ToolError("too_large", "content is larger than 256 KB.");
  for (const text of [content, ...extra]) {
    const rule = findSecret(text);
    if (rule) {
      ctx.log({ event: "write_refused", tool, user: ctx.writer.userId, client: ctx.writer.clientId, result: "secret", rule: rule.id });
      throw new ToolError(
        "secret_detected",
        `Refused: the text looks like a credential (rule: ${rule.id}). Remove it and try again.`,
      );
    }
  }
  return content;
}

function author(ctx: ToolContext) {
  return { name: displayName(ctx.writer), email: authorEmail(ctx.writer) };
}

export function inboxFileName(ctx: ToolContext, title?: string): string {
  const now = (ctx.now ?? (() => new Date()))();
  const iso = now.toISOString(); // 2026-12-06T15:44:00.123Z
  const stamp = `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  const clientSlug =
    slugify(ctx.writer.clientName, 24) || slugify(cimdHost(ctx.writer.clientId) ?? "", 24) || "client";
  const titleSlug = title ? slugify(title, 40) : "";
  const rand = (ctx.randomHex ?? defaultRandomHex)(6);
  return `${INBOX_PREFIX}${stamp}-${clientSlug}${titleSlug ? `-${titleSlug}` : ""}-${rand}.md`;
}

export async function inboxAppend(ctx: ToolContext, content: unknown, title?: unknown) {
  assertWriteAllowed(ctx);
  if (title !== undefined && (typeof title !== "string" || title.length > MAX_TITLE_CHARS)) {
    throw new ToolError("invalid_input", `title must be a string of at most ${MAX_TITLE_CHARS} characters.`);
  }
  const text = checkContent(ctx, "inbox_append", content, typeof title === "string" ? [title] : []);
  // One retry with a new random suffix if the name is taken or GitHub reports
  // a parallel-write conflict (design A.3 rule 1, M5).
  for (let attempt = 0; attempt < 2; attempt++) {
    const path = assertInboxPath(inboxFileName(ctx, title as string | undefined));
    const out = await ctx.storage.createFile(path, text.endsWith("\n") ? text : `${text}\n`, commitMessage("inbox_append", path, ctx.writer), author(ctx));
    if (out.ok) {
      ctx.log({ event: "write", tool: "inbox_append", user: ctx.writer.userId, client: ctx.writer.clientId, path, newSha: out.result.sha, commit: out.result.commitSha, result: "ok" });
      return { path, sha: out.result.sha, commit: out.result.commitSha };
    }
  }
  ctx.log({ event: "write", tool: "inbox_append", user: ctx.writer.userId, client: ctx.writer.clientId, result: "conflict" });
  throw new ToolError("temporary_conflict", "Could not create the note right now. Try again shortly.");
}

export async function beginEdit(ctx: ToolContext, rawPath: unknown) {
  assertWriteAllowed(ctx);
  const path = assertEditableNote(rawPath);
  assertReadableNote(path, ctx.cfg.readPrefixes);
  const file = await readVerified(ctx, path);
  return { path, content: file.content, sha: file.sha };
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export async function commitEdit(ctx: ToolContext, rawPath: unknown, content: unknown, sha: unknown) {
  assertWriteAllowed(ctx);
  const path = assertEditableNote(rawPath);
  assertReadableNote(path, ctx.cfg.readPrefixes);
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new ToolError("invalid_input", "sha must be the value begin_edit returned.");
  const text = checkContent(ctx, "commit_edit", content);

  if ((await gitBlobSha(text)) === sha) {
    return { path, sha, commit: null, changed: false };
  }

  // Confirm the file exists, is a regular file at exactly this path, and the
  // sha is current, before writing. This guarantees commit_edit never
  // creates a file in notes/ (design A.3 rule 2).
  const current = await readVerified(ctx, path);
  if (current.sha !== sha) {
    ctx.log({ event: "write", tool: "commit_edit", user: ctx.writer.userId, client: ctx.writer.clientId, path, oldSha: sha, result: "conflict" });
    throw new ToolError("conflict", "The note changed since begin_edit. Call begin_edit again and reapply your change.");
  }

  const message = commitMessage("commit_edit", path, ctx.writer);
  let out = await ctx.storage.updateFile(path, text, sha, message, author(ctx));
  if (!out.ok && out.reason === "conflict") {
    // A 409 can be a parallel-write clash, not a real sha mismatch (M5):
    // check once, retry once only if the sha is unchanged.
    const again = await ctx.storage.getFile(path);
    if (!again || again.type !== "file" || again.path !== path) throw new ToolError("not_found", "The note no longer exists.");
    if (again.sha !== sha) {
      ctx.log({ event: "write", tool: "commit_edit", user: ctx.writer.userId, client: ctx.writer.clientId, path, oldSha: sha, result: "conflict" });
      throw new ToolError("conflict", "The note changed since begin_edit. Call begin_edit again and reapply your change.");
    }
    out = await ctx.storage.updateFile(path, text, sha, message, author(ctx));
    if (!out.ok && out.reason === "conflict") {
      ctx.log({ event: "write", tool: "commit_edit", user: ctx.writer.userId, client: ctx.writer.clientId, path, oldSha: sha, result: "temporary_conflict" });
      throw new ToolError("temporary_conflict", "GitHub reported a temporary conflict. Try again shortly.");
    }
  }
  if (!out.ok) throw new ToolError("not_found", "The note no longer exists.");
  ctx.log({ event: "write", tool: "commit_edit", user: ctx.writer.userId, client: ctx.writer.clientId, path, oldSha: sha, newSha: out.result.sha, commit: out.result.commitSha, result: "ok" });
  return { path, sha: out.result.sha, commit: out.result.commitSha, changed: true };
}
