/**
 * Runtime configuration, parsed from Worker secrets / vars on every request.
 * Nothing here is cached across requests, so changing a secret takes effect
 * on the next request (design A.2, T11).
 */

export const PROJECT_SLUG = "one-vault-mcp";
export const SERVER_VERSION = "0.2.0";

/** Folders the AI may read when VAULT_ALLOWED_PREFIXES is unset (design §4.1, v26). */
export const DEFAULT_READ_PREFIXES = ["skills/", "notes/", "inbox/"] as const;

export const SCOPE_READ = "vault:read";
export const SCOPE_WRITE = "vault:write";

export interface Env {
  OAUTH_KV: KVNamespace;
  GITHUB_TOKEN?: string;
  VAULT_REPO?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  ALLOWED_GITHUB_USER_IDS?: string;
  ALLOWED_CLIENT_DOMAINS?: string;
  VAULT_ALLOWED_PREFIXES?: string;
  ENABLE_WRITES?: string;
  WRITE_CLIENTS?: string;
  ENABLE_DCR?: string;
  /** "true" turns on the MCP admin tools (design 附錄 C). Default off. */
  ENABLE_MCP_ADMIN?: string;
  /** Exact CIMD client_ids whose connections hold the admin role (design 附錄 C.3). Default empty. */
  BOOTSTRAP_ADMIN_CLIENTS?: string;
  /** Injected by OAuthProvider for the default handler. */
  OAUTH_PROVIDER?: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
}

export interface Config {
  githubToken: string;
  vaultRepo: string;
  githubClientId: string;
  githubClientSecret: string;
  allowedUserIds: Set<string>;
  allowedClientDomains: Set<string>;
  readPrefixes: string[];
  enableWrites: boolean;
  /**
   * Optional ceiling (design 附錄 C.4): when non-empty, only these exact
   * client_ids can ever be approved for writes. Empty = no ceiling; each
   * connection still needs its own approval.
   */
  writeClients: Set<string>;
  enableDcr: boolean;
  enableMcpAdmin: boolean;
  bootstrapAdminClients: Set<string>;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function bool(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function loadConfig(env: Env): Config {
  const readPrefixes = env.VAULT_ALLOWED_PREFIXES
    ? list(env.VAULT_ALLOWED_PREFIXES).map(normalizePrefix).filter((p): p is string => p !== null)
    : [...DEFAULT_READ_PREFIXES];
  const vaultRepo = (env.VAULT_REPO ?? "").trim();
  return {
    githubToken: (env.GITHUB_TOKEN ?? "").trim(),
    vaultRepo: REPO_RE.test(vaultRepo) ? vaultRepo : "",
    githubClientId: (env.GITHUB_CLIENT_ID ?? "").trim(),
    githubClientSecret: (env.GITHUB_CLIENT_SECRET ?? "").trim(),
    // Numeric IDs only: usernames can be renamed and re-registered (audit A3).
    allowedUserIds: new Set(list(env.ALLOWED_GITHUB_USER_IDS).filter((id) => /^[0-9]{1,20}$/.test(id))),
    allowedClientDomains: new Set(list(env.ALLOWED_CLIENT_DOMAINS).map((d) => d.toLowerCase())),
    readPrefixes,
    enableWrites: bool(env.ENABLE_WRITES),
    writeClients: new Set(list(env.WRITE_CLIENTS)),
    enableDcr: bool(env.ENABLE_DCR),
    enableMcpAdmin: bool(env.ENABLE_MCP_ADMIN),
    bootstrapAdminClients: new Set(list(env.BOOTSTRAP_ADMIN_CLIENTS)),
  };
}

/**
 * A configured read prefix must be a plain top-level-or-nested folder like
 * `notes/` or `notes/work/`. Anything odd is dropped rather than trusted.
 */
function normalizePrefix(raw: string): string | null {
  let p = raw.trim();
  if (!p) return null;
  if (!p.endsWith("/")) p += "/";
  if (!/^[A-Za-z0-9_\- ./]+$/.test(p)) return null;
  if (p.startsWith("/") || p.split("/").some((seg) => seg === "." || seg === "..")) return null;
  return p;
}
