# Configuration

> **v0.2.x (unreleased, pre-1.0).** Checked against `@cloudflare/workers-oauth-provider` 1.4.1. `ALLOWED_CLIENT_DOMAINS`, `ENABLE_WRITES`, `WRITE_CLIENTS`, `ENABLE_DCR`, `ENABLE_MCP_ADMIN` and `BOOTSTRAP_ADMIN_CLIENTS` are this project's own settings, enforced by this server. v0.2.0 replaces the consent-page "allow writes" checkbox with per-connection approval (see [Permissions](#permissions)).

Set **every required setting before** you open `/admin` or connect an app. While one is missing or malformed, `/`, `/admin`, `/authorize` and `/callback` answer `503` **Setup incomplete** and list the missing names (never values).

All personal values are **Worker secrets** (`npx wrangler secret put <NAME>`), never committed files. For local development, put **test** values in `.dev.vars` (copy `.dev.vars.example`). `.dev.vars` is in `.gitignore`; never commit it.

## Required

| Name | Example | What it does |
|---|---|---|
| `GITHUB_TOKEN` | `github_pat_...` | Fine-grained token the server uses for your vault. Only your vault repo, with an expiry date. *Contents: Read-only*, or *Read and write* if `ENABLE_WRITES=true`. No other permissions (in particular, no *Workflows* and no *Administration*). |
| `VAULT_REPO` | `octocat/my-vault` | Your private vault repo, as `owner/name`. |
| `GITHUB_CLIENT_ID` | `Ov23li...` | OAuth App client ID, used only to confirm who you are. The app requests no scopes, and the server discards GitHub's sign-in token. |
| `GITHUB_CLIENT_SECRET` | (secret) | OAuth App client secret. |
| `ALLOWED_GITHUB_USER_IDS` | `583231` | Comma-separated numeric GitHub user IDs allowed to sign in. Find yours by opening `https://api.github.com/users/<your-username>` in a browser and copying the number in `"id"` (not `login`, not `node_id`). IDs never change; usernames can be renamed and re-registered by someone else, so they are not used. Empty means no one gets in. |
| `ALLOWED_CLIENT_DOMAINS` | `<app-domain-1>,<app-domain-2>` | Comma-separated host names of the AI apps allowed to connect. An app identifies itself with a Client ID Metadata Document: an `https://` URL it hosts. The host of that URL must **exactly** match one entry (no wildcards, no subdomain matching). Requests from other apps are refused before anything is read from or written to storage (checked by this server before the OAuth library runs). Checked on every request, so removing a domain cuts that app off immediately. The domains real apps use are listed in [setup step 8](setup.md#8-connect-other-ai-apps) once verified. |

## Optional

| Name | Default | Example | What it does |
|---|---|---|---|
| `VAULT_ALLOWED_PREFIXES` | `skills/,notes/,inbox/` | `skills/,notes/` | Comma-separated folders the server may **read**. Everything else is hidden. Remove `inbox/` if you don't want AI to read notes other AIs added. |
| `ENABLE_WRITES` | `false` | `true` | Master switch (kill switch) for the write tools. When `false`, no connection can write, whatever has been approved. Checked on every request. |
| `WRITE_CLIENTS` | empty | `https://<client-domain>/<metadata-path>` | **Optional ceiling.** Comma-separated client IDs (exact match). When set, only these apps can ever be approved for writes, and any other app loses write at once. When empty, any allowed app *can be approved*, but every connection still starts read-only and needs its own approval. Changed in v0.2.0: it used to be required. |
| `ENABLE_MCP_ADMIN` | `false` | `true` | Turns on the admin tools (`list_grants`, `approve_write`, `revoke_grant`, `grant_admin`, `revoke_admin`) for admin connections, and the one-time code shown after sign-in. When `false`, manage everything on `/admin`. Read [the warning in the README](../README.md#admin-tools-read-this-first) before turning it on. |
| `BOOTSTRAP_ADMIN_CLIENTS` | empty | `https://<cli-domain>/<metadata-path>` | Comma-separated client IDs (exact match) whose connections are admins. Use one app that asks you before each tool call (for example a command-line coding agent). Every connection of that app is an admin, including one someone tricked you into approving, so keep it to one app and check `/admin` now and then. Only used when `ENABLE_MCP_ADMIN=true`. |
| `ENABLE_DCR` | `false` | `google` or `true` | `google`: offers `/oauth/register` but accepts only clients whose redirect URIs are all Google account-linking addresses (`https://oauth-redirect(-sandbox\|-test).googleusercontent.com/r/...` or `/a/...`); everything else gets `400 invalid_redirect_uri` and nothing is stored. Needed for the Gemini app (see setup.md, Gemini). Each accepted registration is one KV write. `true`: open registration for any app. Turns on dynamic client registration (in the library: setting `clientRegistrationEndpoint`; with it off, `/oauth/register` does not exist). Leave it off unless an app you need supports neither Client ID Metadata Documents nor a pasted client ID and secret (for those, use **Apps added by hand** on `/admin`; see setup.md, Gemini). With it on, anyone can register an app, app names are self-chosen (shown as unverified in commit trailers), and sign-in spam can use up the daily KV write limit. |

## Always blocked

The server always reads and writes your repo's **default branch** (GitHub code search, used as a fallback for big vaults, only indexes that branch, so search and reads stay consistent).

These are refused whatever the settings say, for reading **and** writing: `.git/`, `.github/`, `.obsidian/`, `.claude/`, `.trash/`, `private/`, any file or folder whose name starts with `.`, symlinks, submodules, absolute paths, backslashes, percent-encoded characters, control characters, and any path containing `..`. Only `.md` files are served.

## What can be written

Fixed, not configurable:

| Folder | Tool | Rule |
|---|---|---|
| `inbox/` | `inbox_append` | Create new files only. The server chooses the file name (`inbox/<UTC time>-<app>-<random>.md`). Never overwrites. |
| `notes/` | `begin_edit`, `commit_edit` | Change existing files only, and only with the current `sha`. No new files, no delete, no rename. |
| Anything else, including `skills/` | none | Never writable by AI. |

Every write: at most 256 KB (reads: at most 1 MB per note), refused if it looks like a credential, and committed with a server-written message and trailers (`Written-by`, `Client-Id`, `Grant-User`, `Tool`). The app cannot set the commit message.

## Search

`search_notes` reads your notes itself. GitHub's code search API often returns nothing for private repos, so the server doesn't rely on it.

How it works, not configurable:

- It looks at every readable file under the allowed folders that ends in `.md`, `.markdown` or `.txt`, in path order.
- It reads them itself (in batches through GitHub's API), up to:
  - **300 files**
  - **100 KB per file**
  - **1 MB in total**
- A note matches when it contains **every** word of the query (not case-sensitive). File names are matched too.
- At most 30 results. Each content hit has up to 3 short pieces of text around the words.

When the vault is bigger than these limits (a file over 100 KB, more than 300 files, more than 1 MB in total, or a folder tree too big for GitHub to return whole):

- The files the scan skipped are searched with **GitHub code search** instead.
- The answer says **`partial: true`**. GitHub code search may miss notes, especially in private repos and in new notes, so treat results as incomplete.

When everything fit, the answer says `partial: false` and the results are complete. To stay complete, keep big files out of the allowed folders, or narrow `VAULT_ALLOWED_PREFIXES`.

## Permissions

Each connection (one app on one device or account, one OAuth grant) has its own rights:

| Right | How a connection gets it | How it loses it |
|---|---|---|
| Read | Signing in (consent page + GitHub sign-in) | Revoke the connection; remove the app's domain; remove your user ID |
| Write | An admin AI approves its pending request with the one-time code you saw after signing in, or you click **Allow writes** on `/admin`. Also needs `ENABLE_WRITES=true` and, if set, `WRITE_CLIENTS` | `/admin` **Remove writes**; revoke the connection; `ENABLE_WRITES=false`; a `WRITE_CLIENTS` ceiling without the app |
| Admin | Its app is in `BOOTSTRAP_ADMIN_CLIENTS`, or an admin AI requested it with `grant_admin` and you confirmed on `/admin`, or **Make admin** on `/admin`. Needs `ENABLE_MCP_ADMIN=true` | `revoke_admin` (not for the last admin); `/admin` **Remove admin**; the `/admin` emergency switch (all admins at once); revoke the connection |

Rules the server enforces (not configurable):

- Admin tools are not listed for non-admins, and calling one gives the same error as an unknown tool.
- `approve_write` works only on a connection that has a pending request, and only with its code. Codes are shown once, to you, after you sign in; they are stored only as a keyed hash, expire after 24 hours, work once, and five wrong tries void them. `list_grants` never shows them.
- A connection can't approve writes for itself or for another connection of the same app, and can't make itself (or its own app) an admin. Use `/admin` for those.
- `grant_admin` only creates a request; nothing changes until you confirm it on `/admin`.
- `revoke_grant` and `revoke_admin` refuse to remove the last admin connection; `/admin` can.
- Every change is first written to the audit log in your vault (`.mcp-audit/<YYYY-MM>.md`, one commit per change, never readable by AI). If that fails, an MCP change is refused. `/admin` actions still go ahead (so an emergency revoke works while GitHub is down) and say the log failed.
- Re-signing in an app creates a **new**, read-only connection; the old one keeps its rights until you revoke it.
- After a change, an app may need to reconnect or reload its tool list to see new tools. KV changes can take up to about a minute to reach every Cloudflare location.

## GitHub OAuth App callback URLs

Register **both** of these as callback URLs on the OAuth App (enter the first, then **Add callback URL** for the second), each exact and with wildcard matching off:

| URL | Used by |
|---|---|
| `https://<worker>.<subdomain>.workers.dev/callback` | Signing in when an AI app connects |
| `https://<worker>.<subdomain>.workers.dev/admin/callback` | Signing in to `/admin` |

GitHub may call them "callback URLs" or "redirect URIs"; they're the same. OAuth Apps accept up to 10 since August 2026 ([GitHub changelog, 2026-08-14](https://github.blog/changelog/2026-08-14-multiple-redirect-uris-and-token-refresh-for-oauth-apps/)). If `/admin/callback` is missing, AI apps still connect, but `/admin` sign-in stops on GitHub's "Be careful! The redirect_uri is not associated with this application." page.

**Expire user access tokens** can stay on (the default for new OAuth Apps): the server uses GitHub's user token once to read your user ID and never stores or refreshes it.

## Admin page

`/admin` uses the same OAuth App and `ALLOWED_GITHUB_USER_IDS`; it needs no extra setting. Its sign-in is a signed cookie (1 hour) keyed from `GITHUB_CLIENT_SECRET`, so rotating that secret signs you out (and voids any pairing codes not yet used). Every action is a POST with a per-session CSRF token and a same-origin check. It shows each connection's write and admin status, admin promotions waiting for you, the audit log, and recent writes. It can allow or remove writes, confirm or decline an admin promotion, make or remove an admin, revoke a connection, and turn MCP admin off for everyone (emergency switch). Permission state lives in `OAUTH_KV` under `perm:` keys; revoking a connection deletes its grant, tokens and `perm:` record.

## `wrangler.jsonc`

Committed with placeholders only:

| Field | Value |
|---|---|
| `kv_namespaces[].id` for `OAUTH_KV` | The ID printed by `npx wrangler kv namespace create OAUTH_KV`. Not a secret, but it's yours, so don't open a pull request with it. `OAUTH_KV` holds sign-in grants only, never note content. |
| `compatibility_flags` | Must include `global_fetch_strictly_public` (required by the library to fetch app metadata documents safely) and `nodejs_compat` (the MCP handler uses `AsyncLocalStorage`). |
| `compatibility_date` | `2024-11-11` or later (required by the library for metadata caching). |
| `observability.redact_query_string` | `true` (needs Wrangler 4.128+). Cloudflare's Workers Logs record each request URL; GitHub's one-time sign-in `code` and `state` arrive in the query string of `/callback` and `/admin/callback`. This makes Cloudflare drop query strings from its logs and traces. Keep it on. |

## Limits to know

| Limit | Value | Effect |
|---|---|---|
| Workers requests (Free) | 100,000 per day, reset 00:00 UTC | Server pauses until reset; no charge |
| Workers CPU time (Free) | 10 ms per request | Tools are designed to stay under it; large notes or very large vaults may not (measured at implementation) |
| Workers outbound requests | 50 per request | Each tool makes 1 to 3 GitHub calls |
| KV writes / deletes / lists (Free) | 1,000 each per day | Writes: sign-in (about 8 with a pending write request), token refresh (2), each permission change (1), each wrong pairing code (1). Lists: `list_grants`, each permission change and each `/admin` view (1–2 each). Keeping DCR off and the app domain allowlist short protects it; repeated sign-in attempts can still use it up (availability only, no data exposed) |
| KV reads (Free) | 100,000 per day | Each MCP request reads 2 keys (3 for an admin connection) |
| GitHub API | 5,000 requests per hour; at most 80 writes per minute and 500 per hour (GitHub's secondary limits, which may change) | Far above personal use; a runaway AI loop is stopped by GitHub's write limit |
| Search content scan | 300 files, 100 KB per file, 1 MB in total | Beyond this, `search_notes` falls back to GitHub code search for the rest and returns `partial: true` ([Search](#search)) |
| GitHub code search (fallback only) | 10 searches per minute, default branch, files under 384 KB | Used only when the scan is partial. Often returns nothing for private repos; `search_notes` returns a clear error when the limit is hit |
| GitHub Actions (private repos) | Monthly included usage on GitHub Free | `secret-scan` runs on every push, including the server's writes. Very frequent auto-commits use more of it |
