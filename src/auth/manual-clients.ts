import type { Config } from "../config";
import { sanitizeOneLine } from "../vault/provenance";

/**
 * Apps added by hand on /admin (design 附錄 D, v31).
 *
 * Some apps (the Gemini app, for example) do not identify themselves with a
 * Client ID Metadata Document. They either register themselves (DCR) or let
 * the user paste a pre-registered client ID and secret. Opening DCR lets
 * anyone on the internet create a client. Instead, the owner creates one
 * confidential client per app on /admin:
 *
 * - the owner types the app's name and its exact redirect URI (Gemini shows
 *   a per-user one under "Advanced features");
 * - the server creates the client with a random ID and secret (library
 *   createClient; the secret is stored only as a hash and shown once);
 * - the client may only send codes to that one redirect URI;
 * - every connection still needs the consent page, the GitHub sign-in and
 *   the user-ID allowlist, and starts read-only.
 *
 * The list lives in one KV key so a check costs at most one KV read, and is
 * only read when a request carries a client_id that is not a URL.
 */

export const MANUAL_CLIENTS_KEY = "settings:manual-clients";
export const MAX_MANUAL_CLIENTS = 10;
export const MANUAL_NAME_MAX = 40;

export interface ManualClient {
  clientId: string;
  name: string;
  redirectUri: string;
  createdAt: number;
  createdBy: string;
}

interface Stored {
  v: 1;
  clients: ManualClient[];
}

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** True when a client_id is a URL (CIMD); those never need the manual list. */
export function looksLikeUrl(clientId: string | null | undefined): boolean {
  return typeof clientId === "string" && /^[a-z][a-z0-9+.-]*:/i.test(clientId);
}

function isManualClient(v: unknown): v is ManualClient {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.clientId === "string" &&
    CLIENT_ID_RE.test(c.clientId) &&
    typeof c.name === "string" &&
    typeof c.redirectUri === "string" &&
    typeof c.createdAt === "number" &&
    typeof c.createdBy === "string"
  );
}

export async function listManualClients(kv: KVNamespace): Promise<ManualClient[]> {
  const raw = await kv.get<Stored>(MANUAL_CLIENTS_KEY, { type: "json" }).catch(() => null);
  if (!raw || raw.v !== 1 || !Array.isArray(raw.clients)) return [];
  return raw.clients.filter(isManualClient).slice(0, MAX_MANUAL_CLIENTS);
}

export async function saveManualClients(kv: KVNamespace, clients: ManualClient[]): Promise<void> {
  const value: Stored = { v: 1, clients: clients.slice(0, MAX_MANUAL_CLIENTS) };
  await kv.put(MANUAL_CLIENTS_KEY, JSON.stringify(value));
}

/** Copy of cfg with the manual list attached. */
export function withManual(cfg: Config, clients: ManualClient[]): Config {
  return { ...cfg, manualClients: new Map(clients.map((c) => [c.clientId, c])) };
}

/**
 * Attach the manual list only when it can matter: a non-URL client_id, or
 * `always` (the /admin page and admin tools, which list every connection).
 */
export async function attachManualClients(cfg: Config, kv: KVNamespace | undefined, clientId: string | null | undefined, always = false): Promise<Config> {
  if (!kv) return cfg;
  if (!always && (clientId === null || clientId === undefined || clientId === "" || looksLikeUrl(clientId))) return cfg;
  return withManual(cfg, await listManualClients(kv));
}

export type RedirectCheck = { ok: true; uri: string } | { ok: false; reason: string };

/**
 * The redirect URI the owner pasted. Exact https URL only: no http (the app
 * is a web service), no user info, no fragment, not this server itself.
 */
export function checkManualRedirect(raw: string, selfOrigin: string): RedirectCheck {
  const value = raw.trim();
  if (value.length === 0 || value.length > 512) return { ok: false, reason: "Paste the app's redirect URI (at most 512 characters)." };
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return { ok: false, reason: "That is not a valid URL." };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "The redirect URI must start with https://." };
  if (u.username || u.password) return { ok: false, reason: "The redirect URI must not contain a user name or password." };
  if (u.hash || value.includes("#")) return { ok: false, reason: "The redirect URI must not contain #." };
  if (u.origin === selfOrigin) return { ok: false, reason: "The redirect URI cannot point at this server." };
  return { ok: true, uri: value };
}

export function cleanManualName(raw: string): string {
  return sanitizeOneLine(raw, MANUAL_NAME_MAX);
}
