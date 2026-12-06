import { SCOPE_READ, SCOPE_WRITE, type Config } from "../config";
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
  /** The user ticked "Allow writes" on the consent page. */
  write: boolean;
}

/** Unencrypted grant metadata, readable by listUserGrants() for /admin. */
export interface GrantMetadata {
  clientName: string;
  nameVerified: boolean;
  write: boolean;
}

export type ClientDecision =
  | { allowed: true; kind: "cimd"; host: string }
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

/** Whether the consent page may offer "Allow writes" to this client. */
export function canOfferWrite(clientId: string, cfg: Config): boolean {
  return cfg.enableWrites && cfg.writeClients.has(clientId);
}

/**
 * The three write conditions (design A.2), evaluated on every call:
 * 1. ENABLE_WRITES=true, 2. client_id is in WRITE_CLIENTS (exact),
 * 3. the user ticked "Allow writes" (grant props) and the token carries vault:write.
 */
export function canWrite(cfg: Config, auth: { clientId?: string; scope: string[] }, props: GrantProps): boolean {
  const clientId = auth.clientId ?? "";
  return (
    cfg.enableWrites &&
    clientId.length > 0 &&
    clientId === props.clientId &&
    cfg.writeClients.has(clientId) &&
    props.write === true &&
    auth.scope.includes(SCOPE_WRITE)
  );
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
    typeof v.write === "boolean"
  );
}
