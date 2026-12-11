import { PROJECT_SLUG } from "../config";
import { ToolError } from "../errors";
import type { VaultStorage } from "../github/storage";
import { sanitizeOneLine } from "../vault/provenance";

/**
 * Audit log for permission changes (design 附錄 C.7).
 *
 * Stored in the vault repo, not in KV:
 * - survives the incident runbook's "delete and recreate OAUTH_KV";
 * - costs no KV writes (1,000/day budget) and 2 GitHub requests per change;
 * - every entry is also a git commit with server-built trailers, so it shows
 *   up in `git log` beside the writes it explains and is mirrored into the
 *   owner's local clone on the next pull (tamper evidence: a rewrite of
 *   history shows as a divergence from the local clone).
 *
 * The folder starts with ".", so the path policy never serves it to an AI and
 * no write tool can reach it. One file per UTC month keeps each file far
 * below the Contents API's 1 MB read limit.
 */

export const AUDIT_DIR = ".mcp-audit";

export type AuditAction =
  | "write_requested"
  | "approve_write"
  | "approve_write_failed_code"
  | "revoke_write"
  | "revoke_grant"
  | "request_admin"
  | "confirm_admin"
  | "decline_admin"
  | "grant_admin"
  | "revoke_admin"
  | "restore_admin"
  | "mcp_admin_disabled"
  | "mcp_admin_enabled"
  | "add_app"
  | "remove_app";

export interface AuditEntry {
  action: AuditAction;
  /** "mcp" = an admin AI through a tool; "admin-page" = the owner on /admin; "sign-in" = the consent flow. */
  via: "mcp" | "admin-page" | "sign-in";
  userId: string;
  actorConnection?: string;
  actorClient?: string;
  targetConnection?: string;
  targetClient?: string;
  targetName?: string;
  note?: string;
}

export function auditPath(now: Date): string {
  return `${AUDIT_DIR}/${now.toISOString().slice(0, 7)}.md`;
}

const clean = (v: string | undefined, max = 200) => sanitizeOneLine(v ?? "", max).replace(/\|/g, "/") || "-";

export function auditLine(e: AuditEntry, now: Date): string {
  return `- ${now.toISOString()} | ${e.action} | via=${e.via} | user=${clean(e.userId, 32)} | actor=${clean(e.actorConnection, 40)} ${clean(e.actorClient)} | target=${clean(e.targetConnection, 40)} ${clean(e.targetClient)} "${clean(e.targetName, 64)}" | ${clean(e.note)}`;
}

export function auditCommitMessage(e: AuditEntry): string {
  return [
    sanitizeOneLine(`audit: ${e.action} ${e.targetConnection ?? ""}`, 200),
    "",
    `Audit-Action: ${e.action}`,
    `Audit-Via: ${e.via}`,
    `Actor-Connection: ${clean(e.actorConnection, 40)}`,
    `Actor-Client: ${clean(e.actorClient, 512)}`,
    `Target-Connection: ${clean(e.targetConnection, 40)}`,
    `Target-Client: ${clean(e.targetClient, 512)}`,
    `Grant-User: ${clean(e.userId, 32)}`,
    "",
  ].join("\n");
}

const AUTHOR = { name: `${PROJECT_SLUG} audit`, email: `audit@${PROJECT_SLUG}.invalid` };

/**
 * Append one line. Throws ToolError("audit_failed") when it could not be
 * recorded; MCP callers then refuse the change (design 附錄 C.7).
 */
export async function appendAudit(storage: VaultStorage, e: AuditEntry, now = new Date()): Promise<void> {
  const path = auditPath(now);
  const line = auditLine(e, now);
  const message = auditCommitMessage(e);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const file = await storage.getFile(path);
      if (!file) {
        const header = `# Permission audit log ${path.slice(AUDIT_DIR.length + 1, -3)} (UTC)\n\nWritten by the server. Do not edit.\n\n`;
        const created = await storage.createFile(path, `${header}${line}\n`, message, AUTHOR);
        if (created.ok) return;
        continue; // created concurrently: read again and append
      }
      if (file.type !== "file" || file.path !== path || file.content === undefined) break;
      const body = file.content.endsWith("\n") ? file.content : `${file.content}\n`;
      const updated = await storage.updateFile(path, `${body}${line}\n`, file.sha, message, AUTHOR);
      if (updated.ok) return;
    }
  } catch (error) {
    if (error instanceof ToolError && error.code === "audit_failed") throw error;
    throw new ToolError("audit_failed", "The change could not be recorded in the audit log, so it was not made. Try again later or use /admin.");
  }
  throw new ToolError("audit_failed", "The change could not be recorded in the audit log, so it was not made. Try again later or use /admin.");
}

export interface AuditView {
  time: string;
  action: string;
  rest: string;
}

/** Last lines of this month's (and, early in a month, last month's) audit file, newest first. */
export async function readAudit(storage: VaultStorage, now = new Date(), max = 50): Promise<AuditView[]> {
  const paths = [auditPath(now)];
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
  paths.push(auditPath(prev));
  const out: AuditView[] = [];
  for (const p of paths) {
    const f = await storage.getFile(p);
    if (!f || f.type !== "file" || f.content === undefined) continue;
    const lines = f.content.split("\n").filter((l) => l.startsWith("- "));
    for (const l of lines.reverse()) {
      const [time, action, ...rest] = l.slice(2).split(" | ");
      out.push({ time: time ?? "", action: action ?? "", rest: rest.join(" | ") });
      if (out.length >= max) return out;
    }
  }
  return out;
}
