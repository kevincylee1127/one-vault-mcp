import { base64url, randomToken } from "../auth/github-login";
import { checkClient } from "../auth/policy";
import type { Config } from "../config";

/**
 * Permission state (design 附錄 C.5). Kept in OAUTH_KV under our own keys and
 * read on every /mcp call, because the OAuth library cannot change a grant's
 * encrypted props or metadata after it is created (props change only inside
 * tokenExchangeCallback during a refresh, and ctx.auth carries no grant ID).
 *
 *   perm:conn:{connectionId}  one record per connection (= one OAuth grant)
 *   perm:settings             server-wide emergency switch
 *
 * connectionId is our own random ID, stored in the grant's props (for /mcp)
 * and metadata (for listUserGrants); it never changes across token refreshes.
 */

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
export const PROMOTION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CODE_FAILURES = 5;
/** 32 symbols, no 0/O/1/I: 8 symbols = 40 bits. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const CONNECTION_ID_RE = /^c_[A-Za-z0-9_-]{16}$/;

export interface PendingWrite {
  /** HMAC of the pairing code; the code itself is never stored. */
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  failures: number;
}

export interface PendingPromotion {
  requestedBy: string; // connectionId of the admin that asked
  requestedByClient: string;
  createdAt: number;
  expiresAt: number;
}

export interface ConnectionRecord {
  v: 1;
  connectionId: string;
  userId: string;
  clientId: string;
  clientName: string;
  nameVerified: boolean;
  createdAt: number;
  updatedAt: number;
  /** Write approved for this connection (by an admin AI with the code, or on /admin). */
  write: boolean;
  /** Admin granted through /admin (on top of BOOTSTRAP_ADMIN_CLIENTS). */
  admin: boolean;
  /** Admin taken away from this connection; overrides BOOTSTRAP_ADMIN_CLIENTS. */
  adminRevoked: boolean;
  pendingWrite?: PendingWrite;
  pendingAdmin?: PendingPromotion;
}

export interface Settings {
  /** Emergency switch set on /admin: no connection holds admin while true. */
  mcpAdminDisabled: boolean;
  updatedAt: number;
}

export const connKey = (connectionId: string) => `perm:conn:${connectionId}`;
export const SETTINGS_KEY = "perm:settings";

export function newConnectionId(): string {
  return `c_${randomToken(12)}`; // 12 bytes -> 16 base64url chars
}

export async function getConnection(kv: KVNamespace, connectionId: string): Promise<ConnectionRecord | null> {
  if (!CONNECTION_ID_RE.test(connectionId)) return null;
  const rec = await kv.get<ConnectionRecord>(connKey(connectionId), { type: "json" });
  if (!rec || rec.v !== 1 || rec.connectionId !== connectionId) return null;
  return rec;
}

export async function putConnection(kv: KVNamespace, rec: ConnectionRecord, now = Date.now()): Promise<void> {
  rec.updatedAt = now;
  await kv.put(connKey(rec.connectionId), JSON.stringify(rec));
}

export async function deleteConnection(kv: KVNamespace, connectionId: string): Promise<void> {
  if (CONNECTION_ID_RE.test(connectionId)) await kv.delete(connKey(connectionId));
}

export async function getSettings(kv: KVNamespace): Promise<Settings> {
  const s = await kv.get<Settings>(SETTINGS_KEY, { type: "json" });
  return { mcpAdminDisabled: s?.mcpAdminDisabled === true, updatedAt: s?.updatedAt ?? 0 };
}

export async function putSettings(kv: KVNamespace, settings: Settings): Promise<void> {
  await kv.put(SETTINGS_KEY, JSON.stringify(settings));
}

// ------------------------------------------------------------ pairing codes

export function newPairingCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b & 31]).join("");
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Accepts "abcd-efgh", "ABCD EFGH" etc. Returns null when it cannot be a code. */
export function normalizeCode(input: string): string | null {
  const c = input.toUpperCase().replace(/[\s-]/g, "");
  if (c.length !== 8) return null;
  for (const ch of c) if (!CODE_ALPHABET.includes(ch)) return null;
  return c;
}

async function codeKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("GITHUB_CLIENT_SECRET is not set");
  const ikm = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("one-vault-mcp"), info: new TextEncoder().encode("pairing-code-v1") },
    ikm,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

export async function hashCode(secret: string, connectionId: string, code: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await codeKey(secret), new TextEncoder().encode(`${connectionId}:${code}`));
  return base64url(new Uint8Array(sig));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// --------------------------------------------------------- effective rights

/** Whether the MCP admin feature is on at all (env switch AND not emergency-disabled). */
export function mcpAdminOn(cfg: Config, settings: Settings): boolean {
  return cfg.enableMcpAdmin && !settings.mcpAdminDisabled;
}

export type AdminSource = "bootstrap" | "granted" | null;

/** Where this connection's admin role comes from, ignoring the on/off switches. */
export function adminSource(cfg: Config, clientId: string, rec: ConnectionRecord | null): AdminSource {
  if (rec?.adminRevoked) return null;
  if (cfg.bootstrapAdminClients.has(clientId)) return "bootstrap";
  if (rec?.admin) return "granted";
  return null;
}

/** Admin right now: feature on, client still allowed, and a role source. Re-evaluated on every call. */
export function isEffectiveAdmin(cfg: Config, settings: Settings, clientId: string, rec: ConnectionRecord | null): boolean {
  return mcpAdminOn(cfg, settings) && checkClient(clientId, cfg).allowed && adminSource(cfg, clientId, rec) !== null;
}

/** WRITE_CLIENTS is an optional ceiling: empty = any allowed client may be approved. */
export function withinWriteCeiling(cfg: Config, clientId: string): boolean {
  return cfg.writeClients.size === 0 || cfg.writeClients.has(clientId);
}

/** Write right now (design 附錄 C.4). Re-evaluated on every call. */
export function isEffectiveWriter(
  cfg: Config,
  auth: { clientId?: string },
  props: { clientId: string; userId: string; connectionId: string },
  rec: ConnectionRecord | null,
): boolean {
  const clientId = auth.clientId ?? "";
  return (
    cfg.enableWrites &&
    clientId.length > 0 &&
    clientId === props.clientId &&
    checkClient(clientId, cfg).allowed &&
    withinWriteCeiling(cfg, clientId) &&
    rec !== null &&
    rec.connectionId === props.connectionId &&
    rec.clientId === clientId &&
    rec.userId === props.userId &&
    rec.write === true
  );
}

/** Whether a new connection should get a pending write request at sign-in. */
export function shouldCreatePending(cfg: Config, settings: Settings, clientId: string): boolean {
  return cfg.enableWrites && mcpAdminOn(cfg, settings) && withinWriteCeiling(cfg, clientId);
}
