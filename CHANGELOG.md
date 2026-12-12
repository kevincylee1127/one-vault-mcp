# Changelog

All notable changes are listed here. This project uses [Semantic Versioning](https://semver.org).

## Unreleased (0.2.x)

### License

- Licensed under MIT (`LICENSE`). Decided by the project owner on 2026-12-09.

### Fixes found by the 2026-12-09 live test (Cloudflare Workers Free, Claude Code)

- **Every tool failed on a real Worker** with "Illegal invocation": the GitHub client called the global `fetch` unbound, which workerd rejects. Unit and e2e tests injected their own fetcher, so they missed it. Now wrapped; regression test added. (commit `ba86d4e`)
- **`search_notes` found nothing in note contents**, because GitHub's REST code search often returns nothing for private repos. The server now reads note contents itself (up to 300 files, 100 KB per file, 1 MB in total) and only uses code search for what the scan skipped, in which case the answer says `partial: true`. (commit `75b47f5`)
- **`/admin` buttons answered "Cross-site request refused."** The page sends `Referrer-Policy: no-referrer`, so browsers send `Origin: null` on its own form posts. `null` is now treated as "no Origin" and the request must carry `Sec-Fetch-Site: same-origin`; the per-session CSRF token is still checked. (commit `0df635a`)
- **`/admin` answered a bare `500` until the `GITHUB_*` secrets existed.** `/`, `/admin`, `/authorize` and `/callback` now answer `503` **Setup incomplete** and list each missing or malformed required setting by name (never its value): `OAUTH_KV`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_TOKEN`, `VAULT_REPO` (also when not `owner/repo`), `ALLOWED_GITHUB_USER_IDS` (also when it holds no numeric ID), `ALLOWED_CLIENT_DOMAINS`. Tests added. `/mcp` is unchanged.
- **The one-time GitHub `code` and `state` appeared in Cloudflare's logs** as part of the `/callback` URL. Those request URLs are recorded by Cloudflare's built-in Workers Logs, not by this server's code. `wrangler.jsonc` now sets `observability.redact_query_string: true` (Wrangler 4.128+), which tells Cloudflare to drop query strings from its logs and traces. As defence in depth, the server's own logger now replaces `code`, `state`, `code_verifier` and token parameters in any logged string with `REDACTED`. Tests added (`test/logging.test.ts`). Not yet checked on a live deployment.

### Added

- **Apps added by hand on `/admin`** (for apps without a Client ID Metadata Document, such as the Gemini app). The owner pastes the app's exact `https://` redirect URI; the server creates a confidential client with a random ID and secret (stored as a hash, shown once), allowed only for that redirect URI. Dynamic registration stays off. Each connection still goes through the consent page and GitHub sign-in and starts read-only. **Remove** deletes the client and revokes its connections. At most 10. Both changes are written to the audit log (`add_app`, `remove_app`). The token endpoint now also reads the client ID from an HTTP Basic header for the allowlist check. Tests added (`test/manual-clients.test.ts`).

### Fixes found by the 2026-12-11/12 Gemini app test

- **The Gemini app never got control back after Approve.** The consent page sent a Content-Security-Policy `form-action` list. Chrome checks `form-action` on every redirect after a form submit, so the hop from Google's redirect page to its next Google host was blocked and the sign-in silently stopped. The consent page no longer sends `form-action` (it still has `default-src 'none'`, no framing, `base-uri 'none'`); every other page keeps it. Tests added. (commit `a7276e2`)
- **No `Cross-Origin-Opener-Policy: same-origin` on the consent and Connected pages**, so apps that sign in through a popup keep their link to it. Framing stays blocked. (commit `8ef4973`)

### Added (Gemini)

- **`ENABLE_DCR=google`**: offers `/oauth/register` (the Gemini app requires it) but accepts only clients whose redirect URIs are all Google account-linking addresses. Anything else gets `400 invalid_redirect_uri` before anything is stored. Each accepted registration is one KV write. Tested live with the Gemini app, read and write, 2026-12-12. Tests added (`test/registration.test.ts`). (commit `d83ca4e`)

### Fixed

- `inbox_append` files now end with a newline (found in the 2026-12-11 Claude Desktop test).

### Performance

- **First request in each fresh Worker isolate used 13–43 ms of CPU** (Free limit: 10 ms per request; warm requests used 3–5 ms). A personal server gets little traffic, so most requests land on a fresh isolate. Cause: the MCP SDK and zod build their validation schemas lazily, inside the first billed request. The server now calls the SDK's `preloadSchemas()` and builds its own tool schemas once at module scope (`src/warmup.ts`), which runs while the isolate starts. Cloudflare had not stopped any request in the test logs; this adds headroom. Local benchmark: first `tools/list` 31 ms to 19 ms. Tests added (`test/warmup.test.ts`).

### Docs

- `docs/setup.md` reorganised around the order that worked live: vault from template → KV + first deploy → numeric GitHub user ID → OAuth App with **both** callback URLs → fine-grained token → **every** setting before `/admin` → connect Claude Code and test → other apps → writes. Section numbers changed (clients are now step 8, writes step 10, troubleshooting step 12).
- Tested-live note: read-only tools, writes (`inbox_append`, `begin_edit`/`commit_edit`) and `/admin` on 2026-12-09 with Claude Code. Still untested: claude.ai, ChatGPT, Cursor, MCP admin role, revoke propagation.
- OAuth App: how to add the second callback URL (**Add callback URL**), wildcard matching off, "callback URL" = "redirect URI", up to 10 since August 2026; "Expire user access tokens" can stay on (the server uses GitHub's user token once to read the user ID and never stores it). New troubleshooting row for GitHub's "Be careful! The redirect_uri is not associated with this application." page.
- Easy way to find the numeric user ID (`https://api.github.com/users/<login>` → `"id"`).
- Fine-grained token permissions can be edited in place; the token value doesn't change, so nothing needs re-pasting into Cloudflare.
- Writes: the tested flow (token → Read and write, `ENABLE_WRITES=true`, `WRITE_CLIENTS` = Claude Code's client ID, **Allow writes** on `/admin`, then `/mcp` → **Reconnect** in Claude Code) and the write test checklist with the expected `conflict` and `forbidden_path` answers. Commit authors such as `Claude Code <claude.ai@one-vault-mcp.invalid>` are accepted by GitHub (verified live).
- `docs/ai-assisted-setup.md`: checkpoints reordered the same way; new checkpoints for the user ID and for writes; the starter prompt and rules now tell the helper AI to test only through the vault MCP tools, never local files.
- `docs/ai-assisted-setup.md` rewritten for an AI reader: hard rules at the top (never see a secret, stage files by name, stay inside the repo, test only through the vault MCP tools, read-only until the human asks, don't retry a refused write, Free plan only); a new checkpoint 0 (Node.js 22+); every checkpoint has the same parts (Goal, Who does it, Steps, Verify, Stop and ask, Common errors) with exact commands, expected output and error text checked against the code.
- New root `AGENTS.md` for any AI that opens the repo (setup → the AI guide; contributing → `CONTRIBUTING.md`, `npm test`, `npx tsc --noEmit`; the hard rules). `CLAUDE.md` points to it. Linked from the README.
- Fix: after Claude Code signs in on a read-only server, the browser goes straight back to the app. The server's "Connected: ... (read-only)" page only appears when `ENABLE_WRITES` and `ENABLE_MCP_ADMIN` are both `true`; the docs said it always appeared.
- New "Logs and privacy" notes in setup, configuration and the threat model (T10).
- `docs/vault-guide.md`: template maintainers must tick **Settings → General → Template repository** for the "Use this template" button.
- Earlier in this cycle: new [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md); README "Set it up with an AI assistant" section; Node.js 22 or newer; `docs/configuration.md` checked against `workers-oauth-provider` 1.4.1, new [Search](docs/configuration.md#search) section.

### Dependencies

- `@cloudflare/workers-oauth-provider` pinned to 1.4.1. Client ID Metadata Documents and `jwks_uri` are now fetched without following redirects: an app whose client ID URL answers with a 3xx redirect is refused. Each allowed app's client ID URL must answer 200 directly.

### Fixes found by the 2026-12-07 local end-to-end self-test

- Creating a note no longer reports "already exists" (and retries under a new name) when GitHub refuses the write for another reason, such as a rejected author email. Only GitHub's `"sha" wasn't supplied` answer means the file exists; any other `422` is reported as `upstream_error`.
- Base64 encoding/decoding uses the native `node:buffer` (already enabled by `nodejs_compat`) instead of a pure-JS loop. In a local benchmark this cut CPU for a 250 KB `inbox_append` from about 16 ms to about 7 ms.
- New local end-to-end harness in `test/e2e/` (test-only; not part of the deployed Worker).

### 0.2.0 (permissions and admin role, implemented 2026-12-06, not yet deployed or tagged)

- **Breaking:** the consent page no longer has an "Allow writes" checkbox, and tokens carry only `vault:read`. Every connection starts read-only and is approved for writes one connection at a time (on `/admin`, or by an admin AI with a one-time code). Grants made by 0.1.0 have no connection ID and must reconnect.
- `WRITE_CLIENTS` is now an optional ceiling (empty = decide per connection) instead of a required list. `ENABLE_WRITES` stays the kill switch.
- New, off by default: `ENABLE_MCP_ADMIN`, `BOOTSTRAP_ADMIN_CLIENTS`, and admin tools `list_grants`, `approve_write`, `revoke_grant`, `grant_admin`, `revoke_admin`, visible only to admin connections.
- Guards: one-time pairing codes (hashed, 24 h, single use, 5 tries); no self-approval or self-promotion (same connection or same app); `grant_admin` needs confirmation on `/admin`; the last admin can't be removed through MCP.
- Audit log of every permission change in the vault (`.mcp-audit/<YYYY-MM>.md`, one commit each, never served to AI); MCP changes are refused if it can't be written.
- `/admin`: allow/remove writes, confirm/decline admin promotions, make/remove/restore admin, emergency switch to turn MCP admin off for everyone, audit log view.

### 0.1.0 (first release, implemented 2026-12-06, not yet deployed or tagged)

The first release contains the complete feature set. There are no later "phases".

- Read tools: `list_skills`, `get_skill`, `search_notes`, `list_notes`, `read_note` (returns `sha`).
- Write tools, off by default (`ENABLE_WRITES=false`): `inbox_append` (new notes in `inbox/` only, never overwrites) and `begin_edit` / `commit_edit` (edit existing notes in `notes/` only, refused if the `sha` doesn't match). No delete or rename. `skills/`, `.github/` and `private/` are never writable.
- Per-app write access: only apps in `WRITE_CLIENTS`, and only when you tick "Allow writes" on the consent page.
- Writer provenance: every server commit is authored by the app's name and carries `Written-by`, `Client-Id`, `Grant-User` and `Tool` trailers; docs show how to list and revert one app's changes.
- Server-side check that refuses writes that look like common credentials, and a size limit on writes.
- OAuth sign-in with `workers-oauth-provider` in a single Worker: consent page on every authorization, GitHub sign-in with a numeric user ID allowlist, Client ID Metadata Documents from allowed app domains, dynamic client registration off by default.
- Folder rules: `VAULT_ALLOWED_PREFIXES` (default `skills/,notes/,inbox/`); `.git/`, `.github/`, `.obsidian/`, `.claude/`, `.trash/`, `private/` and symlinks always blocked.
- Admin page `/admin` on the same Worker: GitHub sign-in limited to `ALLOWED_GITHUB_USER_IDS`; lists connected apps (name, time connected, can write); revokes one connection (POST with CSRF token); shows recent server writes read from commit trailers. Never cached, cannot be framed, stores nothing in KV.
- MCP transport: Streamable HTTP at `/mcp` with the stateless `createMcpHandler` from `agents/mcp/server` and the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). No Durable Objects.
- Documentation: setup (including AI-assisted setup and turning on writes), vault guide (secret protection, syncing, seeing and undoing AI changes), configuration, threat model.
- Companion vault template with the skills-index workflow and two-layer gitleaks secret scanning.
