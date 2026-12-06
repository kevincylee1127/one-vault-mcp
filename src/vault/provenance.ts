import { PROJECT_SLUG } from "../config";

/**
 * Writer provenance (design A.8). Everything here is built by the server;
 * the AI never supplies commit text.
 */

export type WriteTool = "inbox_append" | "commit_edit";

export interface Writer {
  clientId: string;
  /** Name from the client's metadata document (CIMD) or registration (DCR). */
  clientName: string;
  /** true when the name comes from a CIMD document on a verified domain. */
  nameVerified: boolean;
  /** GitHub numeric user ID that approved the grant. */
  userId: string;
}

const MAX_NAME = 64;

/**
 * Strip everything that could break out of a single trailer line: C0/C1
 * controls, Unicode line/paragraph separators, zero-width and bidi format
 * characters. Collapse whitespace, trim, truncate to 64 code points.
 */
export function sanitizeOneLine(value: string, max = MAX_NAME): string {
  const cleaned = value
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : cleaned;
}

export function displayName(writer: Writer): string {
  const base = sanitizeOneLine(writer.clientName) || "Unknown app";
  return writer.nameVerified ? base : `${base} (unverified name)`;
}

/** Host of a CIMD client_id URL, or null for DCR / pre-registered IDs. */
export function cimdHost(clientId: string): string | null {
  try {
    const url = new URL(clientId);
    if (url.protocol !== "https:") return null;
    if (url.pathname === "/" || url.pathname === "") return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Author email that can never be delivered (RFC 2606 `.invalid`). */
export function authorEmail(writer: Writer): string {
  const host = cimdHost(writer.clientId);
  const local = (host ?? "dcr-client").replace(/[^a-z0-9.-]/g, "-").slice(0, 64) || "client";
  return `${local}@${PROJECT_SLUG}.invalid`;
}

export function slugify(value: string, max = 40): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

export function commitMessage(tool: WriteTool, path: string, writer: Writer): string {
  const subject = tool === "inbox_append" ? `inbox: add ${path}` : `notes: edit ${path}`;
  return [
    sanitizeOneLine(subject, 600),
    "",
    `Written-by: ${displayName(writer)}`,
    `Client-Id: ${sanitizeOneLine(writer.clientId, 512)}`,
    `Grant-User: ${sanitizeOneLine(writer.userId, 32)}`,
    `Tool: ${tool}`,
    "",
  ].join("\n");
}

export interface ParsedTrailers {
  writtenBy: string;
  clientId: string;
  grantUser: string;
  tool: string;
  subject: string;
  path: string | null;
}

/** Parse a Worker-written commit message. Returns null when it is not one. */
export function parseTrailers(message: string): ParsedTrailers | null {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const subject = lines[0] ?? "";
  const found: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const m = /^(Written-by|Client-Id|Grant-User|Tool): (.*)$/.exec(line);
    if (m && !(m[1]! in found)) found[m[1]!] = m[2]!;
  }
  if (!found["Written-by"] || !found["Client-Id"] || !found["Grant-User"] || !found["Tool"]) return null;
  const pm = /^(?:inbox: add|notes: edit) (.+)$/.exec(subject);
  return {
    writtenBy: found["Written-by"],
    clientId: found["Client-Id"],
    grantUser: found["Grant-User"],
    tool: found["Tool"],
    subject,
    path: pm ? pm[1]! : null,
  };
}
