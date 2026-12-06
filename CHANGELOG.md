# Changelog

All notable changes are listed here. This project uses [Semantic Versioning](https://semver.org).

## Unreleased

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
