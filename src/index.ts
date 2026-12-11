import { insufficientScope, OAuthProvider, type OAuthHelpers, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAdmin } from "./admin/admin";
import { CALLBACK_PATH, clientRefusedPage, handleAuthorize, handleCallback } from "./auth/authorize";
import { attachManualClients } from "./auth/manual-clients";
import { checkGoogleRegistration } from "./auth/registration";
import { checkClient, hasReadScope, isGrantProps } from "./auth/policy";
import { loadConfig, missingSettings, SCOPE_READ, SCOPE_WRITE, type Env } from "./config";
import { GitHubStorage } from "./github/storage";
import { escapeHtml, htmlResponse, setupIncompletePage } from "./html";
import { consoleLogger } from "./log";
import { buildMcpServer } from "./mcp";
import type { AdminToolContext } from "./perm/tools";
import { adminSource, getConnection, getSettings, isEffectiveAdmin, isEffectiveWriter, type ConnectionRecord } from "./perm/store";
import type { ToolContext } from "./vault/tools";
import { warmUp } from "./warmup";

export type { Env } from "./config";

export const MCP_PATH = "/mcp";
export const AUTHORIZE_PATH = "/authorize";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER_PATH = "/oauth/register";

function jsonError(status: number, error: string, description: string): Response {
  return Response.json({ error, error_description: description }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Protected /mcp handler. Runs after the library has validated the bearer token. */
export const apiHandler = {
  async fetch(request: Request, env: Env, ctx: OAuthResourceContext<unknown>): Promise<Response> {
    const base = loadConfig(env);
    // Apps added by hand: one KV read, only for a non-URL client_id, or when admin tools may list them.
    const cfg = await attachManualClients(base, env.OAUTH_KV, ctx.auth.clientId, base.enableMcpAdmin);
    const props = ctx.props;
    if (!isGrantProps(props)) return jsonError(401, "invalid_token", "Unrecognised grant. Reconnect the app.");
    // Re-checked on every request so config changes apply immediately (T11).
    if (!checkClient(ctx.auth.clientId, cfg).allowed || props.clientId !== ctx.auth.clientId) {
      return jsonError(403, "client_not_allowed", "This app is no longer allowed on this server.");
    }
    if (!cfg.allowedUserIds.has(props.userId) || (ctx.auth.userId !== undefined && ctx.auth.userId !== props.userId)) {
      return jsonError(403, "user_not_allowed", "This GitHub account is no longer allowed on this server.");
    }
    if (!hasReadScope(ctx.auth.scope)) return insufficientScope(ctx.auth, [SCOPE_READ]);
    if (!cfg.githubToken || !cfg.vaultRepo) {
      return jsonError(503, "not_configured", "The server is missing GITHUB_TOKEN or VAULT_REPO.");
    }

    const auth = { clientId: ctx.auth.clientId };
    // Permission state is read from KV on every request (design 附錄 C.5), so an
    // approval or revocation applies on the next call. One KV read when writes
    // or MCP admin are on; one more only for a connection that could be admin.
    const rec: ConnectionRecord | null =
      cfg.enableWrites || cfg.enableMcpAdmin ? await getConnection(env.OAUTH_KV, props.connectionId) : null;
    const record = rec && rec.userId === props.userId && rec.clientId === props.clientId ? rec : null;
    let admin: AdminToolContext | null = null;
    if (cfg.enableMcpAdmin && adminSource(cfg, props.clientId, record) !== null) {
      const settings = await getSettings(env.OAUTH_KV);
      if (isEffectiveAdmin(cfg, settings, props.clientId, record)) {
        admin = {
          deps: {
            oauth: env.OAUTH_PROVIDER as OAuthHelpers,
            kv: env.OAUTH_KV,
            cfg,
            settings,
            storage: new GitHubStorage(cfg.githubToken, cfg.vaultRepo),
            log: consoleLogger,
          },
          actor: { userId: props.userId, connectionId: props.connectionId, clientId: props.clientId },
        };
      }
    }
    const toolCtx: ToolContext = {
      cfg,
      storage: new GitHubStorage(cfg.githubToken, cfg.vaultRepo),
      writer: { clientId: props.clientId, clientName: props.clientName, nameVerified: props.nameVerified, userId: props.userId },
      canWrite: () => isEffectiveWriter(cfg, auth, props, record),
      log: consoleLogger,
    };
    const handler = createMcpHandler(() => buildMcpServer(toolCtx, admin), { route: MCP_PATH });
    return handler(request, env, ctx);
  },
};

/** Everything that is not /mcp and not owned by the library. */
export const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === AUTHORIZE_PATH || path === CALLBACK_PATH || path === "/") {
      const missing = missingSettings(env);
      if (missing.length > 0) return setupIncompletePage(missing);
    }
    if (path === AUTHORIZE_PATH) return handleAuthorize(request, env);
    if (path === CALLBACK_PATH) return handleCallback(request, env);
    if (path === "/admin" || path.startsWith("/admin/")) return handleAdmin(request, env);
    if (path === "/" && request.method === "GET") {
      return htmlResponse(
        "Vault MCP server",
        `<h1>Vault MCP server</h1><p>This is a private Model Context Protocol server. Connect an AI app to <code>${escapeHtml(new URL(MCP_PATH, request.url).toString())}</code>.</p><p><a href="/admin">Admin</a></p>`,
      );
    }
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  },
};

/**
 * The provider is built per request: the resource URL is this Worker's own
 * origin (library docs, migration-1.x "build the provider per request"), and
 * the CIMD fallback filter needs this request's config.
 */
export function buildProvider(request: Request, env: Env): OAuthProvider<Env> {
  const cfg = loadConfig(env);
  const origin = new URL(request.url).origin;
  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: apiHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    // DCR stays off unless ENABLE_DCR=true or google (design v17, v33). Off = no /oauth/register route.
    ...(cfg.enableDcr ? { clientRegistrationEndpoint: REGISTER_PATH } : {}),
    // vault:write stays advertised so clients that ask for it still connect, but it is never
    // granted since v0.2.0: write is a per-connection permission in KV (design 附錄 C.4).
    scopesSupported: [SCOPE_READ, SCOPE_WRITE],
    requiredScopes: [SCOPE_READ],
    resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin], resource_name: "Vault MCP server" },
    clientIdMetadataDocumentEnabled: true,
    // Keep last-good CIMD copies in KV only for allowlisted apps (final review H1).
    clientIdMetadataDocumentFallback: { eligible: (clientId: string) => checkClient(clientId, cfg).allowed },
    onError: ({ code, status, internal }) => {
      consoleLogger({ event: "oauth_error", result: `${code}:${internal?.reason ?? ""}`, status });
    },
  });
}

/** client_id from an HTTP Basic client authentication header (RFC 6749 2.3.1), or null. */
export function basicClientId(header: string | null): string | null {
  if (!header || !/^Basic\s+/i.test(header)) return null;
  try {
    const decoded = atob(header.replace(/^Basic\s+/i, "").trim());
    const idx = decoded.indexOf(":");
    if (idx <= 0) return null;
    return decodeURIComponent(decoded.slice(0, idx).replace(/\+/g, "%20"));
  } catch {
    return null;
  }
}

/**
 * Checks that must run BEFORE the library can write anything to KV.
 * /authorize is checked again inside handleAuthorize (before parseAuthRequest).
 */
export async function preflight(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === TOKEN_PATH && request.method === "POST") {
    const type = request.headers.get("Content-Type") ?? "";
    let clientId: string | null = basicClientId(request.headers.get("Authorization"));
    if (type.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(await request.clone().text());
      clientId ??= form.get("client_id");
    }
    if (clientId !== null) {
      const cfg = await attachManualClients(loadConfig(env), env.OAUTH_KV, clientId);
      if (!checkClient(clientId, cfg).allowed) return jsonError(401, "invalid_client", "Client not allowed.");
    }
  }
  if (url.pathname === REGISTER_PATH && request.method === "POST") {
    const cfg = loadConfig(env);
    if (cfg.dcrMode === "google") {
      const check = checkGoogleRegistration(await request.clone().text());
      if (!check.ok) {
        consoleLogger({ event: "registration_refused", result: check.error });
        return jsonError(400, check.error, check.description);
      }
    }
  }
  if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
    // A half-configured server says what is missing instead of "app not allowed" or a 500.
    const missing = missingSettings(env);
    if (missing.length > 0) return setupIncompletePage(missing);
    const clientId = url.searchParams.get("client_id");
    const cfg = await attachManualClients(loadConfig(env), env.OAUTH_KV, clientId);
    const decision = checkClient(clientId, cfg);
    if (!decision.allowed) return clientRefusedPage(decision);
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const early = await preflight(request, env);
    if (early) return early;
    return buildProvider(request, env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

// Build schemas while the isolate starts, not inside a billed request
// (Workers Free: 10 ms CPU per request). See src/warmup.ts.
export const WARMED_UP = warmUp();
