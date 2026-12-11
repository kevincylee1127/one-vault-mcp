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
  /**
   * ENABLE_DCR=true: open dynamic registration (any redirect URI).
   * ENABLE_DCR=google: registration only for Google's account-linking redirect
   * URIs (Gemini app), see src/auth/registration.ts. Anything else: off.
   */
  dcrMode: "off" | "open" | "google";
  enableMcpAdmin: boolean;
  bootstrapAdminClients: Set<string>;
  /**
   * Apps added by hand on /admin (src/auth/manual-clients.ts), keyed by
   * client_id. Empty unless the request attached the list from KV.
   */
  manualClients: Map<string, { name: string }>;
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

function dcrMode(value: string | undefined): "off" | "open" | "google" {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "true") return "open";
  if (v === "google") return "google";
  return "off";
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
    enableDcr: dcrMode(env.ENABLE_DCR) !== "off",
    dcrMode: dcrMode(env.ENABLE_DCR),
    enableMcpAdmin: bool(env.ENABLE_MCP_ADMIN),
    bootstrapAdminClients: new Set(list(env.BOOTSTRAP_ADMIN_CLIENTS)),
    manualClients: new Map(),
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

export interface MissingSetting {
  /** Setting or binding name. Never its value. */
  name: string;
  /** What is wrong, in plain words. */
  problem: string;
}

/**
 * Settings the sign-in pages (/authorize, /callback, /admin) cannot work without.
 * Reports names only, never values (live test 2026-12-09: /admin returned a bare
 * 500 until the GITHUB_* secrets existed). Optional settings are not listed.
 */
export function missingSettings(env: Env): MissingSetting[] {
  const out: MissingSetting[] = [];
  const blank = (v: string | undefined) => (v ?? "").trim().length === 0;
  if (!env.OAUTH_KV) out.push({ name: "OAUTH_KV", problem: "KV namespace binding is missing (wrangler.jsonc kv_namespaces)." });
  if (blank(env.GITHUB_CLIENT_ID)) out.push({ name: "GITHUB_CLIENT_ID", problem: "not set (GitHub OAuth App client ID)." });
  if (blank(env.GITHUB_CLIENT_SECRET)) out.push({ name: "GITHUB_CLIENT_SECRET", problem: "not set (GitHub OAuth App client secret)." });
  if (blank(env.GITHUB_TOKEN)) out.push({ name: "GITHUB_TOKEN", problem: "not set (fine-grained personal access token for the vault repo)." });
  if (blank(env.VAULT_REPO)) out.push({ name: "VAULT_REPO", problem: "not set (owner/repo of your private vault)." });
  else if (!REPO_RE.test((env.VAULT_REPO ?? "").trim())) out.push({ name: "VAULT_REPO", problem: "must look like owner/repo, with no https:// and no .git." });
  if (blank(env.ALLOWED_GITHUB_USER_IDS)) out.push({ name: "ALLOWED_GITHUB_USER_IDS", problem: "not set (your numeric GitHub user ID)." });
  else if (list(env.ALLOWED_GITHUB_USER_IDS).every((id) => !/^[0-9]{1,20}$/.test(id)))
    out.push({ name: "ALLOWED_GITHUB_USER_IDS", problem: "has no numeric ID. Use the number from https://api.github.com/users/<login> (\"id\"), not the login name." });
  if (blank(env.ALLOWED_CLIENT_DOMAINS)) out.push({ name: "ALLOWED_CLIENT_DOMAINS", problem: "not set (for example claude.ai)." });
  return out;
}
