import { SCOPE_READ, type Config } from "../config";
import { cimdHost } from "../vault/provenance";

/**
 * What completeAuthorization() stores in the grant's encrypted props.
 * Handlers receive it as ctx.props.
 */
export interface GrantProps {
  userId: string;
  clientId: string;
  clientName: string;
  /** true when the client is a CIMD client on a verified domain. */
  nameVerified: boolean;
  /**
   * Our own stable ID for this connection (one OAuth grant). Keys the
   * permission record perm:conn:{connectionId} (design 附錄 C.5). Write and
   * admin rights are NOT in props: the library cannot change props later.
   */
  connectionId: string;
}

/** Unencrypted grant metadata, readable by listUserGrants() for list_grants and /admin. */
export interface GrantMetadata {
  clientName: string;
  nameVerified: boolean;
  connectionId: string;
}

export type ClientDecision =
  | { allowed: true; kind: "cimd"; host: string }
  | { allowed: true; kind: "manual"; name: string }
  | { allowed: true; kind: "registered" }
  | { allowed: false; reason: "domain_not_allowed"; host: string }
  | { allowed: false; reason: "dcr_disabled" }
  | { allowed: false; reason: "missing" };

/**
 * Client allowlist (design T9, A.2). Run BEFORE the OAuth library sees a
 * request, so a refused client causes no KV read or write.
 *
 * - A CIMD client_id (https URL with a path): its host must equal one entry
 *   of ALLOWED_CLIENT_DOMAINS exactly. No suffix or wildcard matching.
 * - A client added by hand on /admin (cfg.manualClients): always, until removed.
 *   The caller must have attached the list (attachManualClients) first.
 * - Any other client_id (DCR-registered): only when ENABLE_DCR=true.
 */
export function checkClient(clientId: string | null | undefined, cfg: Config): ClientDecision {
  if (!clientId) return { allowed: false, reason: "missing" };
  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:/i.test(clientId);
  if (looksLikeUrl) {
    const host = cimdHost(clientId);
    if (!host) return { allowed: false, reason: "domain_not_allowed", host: safeHost(clientId) };
    if (!cfg.allowedClientDomains.has(host)) return { allowed: false, reason: "domain_not_allowed", host };
    return { allowed: true, kind: "cimd", host };
  }
  const manual = cfg.manualClients.get(clientId);
  if (manual) return { allowed: true, kind: "manual", name: manual.name };
  if (!cfg.enableDcr) return { allowed: false, reason: "dcr_disabled" };
  return { allowed: true, kind: "registered" };
}

function safeHost(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function hasReadScope(scope: string[]): boolean {
  return scope.includes(SCOPE_READ);
}

export function isGrantProps(value: unknown): value is GrantProps {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.userId === "string" &&
    typeof v.clientId === "string" &&
    typeof v.clientName === "string" &&
    typeof v.nameVerified === "boolean" &&
    typeof v.connectionId === "string" &&
    /^c_[A-Za-z0-9_-]{16}$/.test(v.connectionId)
  );
}
