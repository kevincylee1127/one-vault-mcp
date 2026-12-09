# Changelog

All notable changes are listed here. This project uses [Semantic Versioning](https://semver.org).

## Unreleased

### Docs

- New [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md): set up step by step with an AI assistant. Starter prompt, 13 checkpoints with commands, checks and common fixes, based on the 2026-12-09 live deploy.
- README: "Set it up with an AI assistant" section; states the project is pre-1.0 and read-only by default.
- `docs/setup.md`: points to the new guide; Node.js 22 or newer; Cloudflare dashboard path for secrets; `/admin` check; new troubleshooting rows (search, `/admin` 500, first-call CPU, stale `.wrangler/state`); Claude Code marked verified on a deployed Worker (read-only).
- `docs/configuration.md`: checked against `workers-oauth-provider` 1.4.1 (was 1.4.0); new [Search](docs/configuration.md#search) section with the content-scan limits.

### Fixes found by the 2026-12-09 live test

- The GitHub client no longer crashes on a real Worker ("Illegal invocation" when calling the global `fetch` unbound). Every tool failed before this fix.
- `search_notes` now reads note contents itself, because GitHub's code search often returns nothing for private repos. It scans up to 300 files, 100 KB per file, 1 MB in total. Beyond that it falls back to GitHub code search for the rest and returns `partial: true`.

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
