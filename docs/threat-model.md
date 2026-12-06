# Threat model

> **v0.1.0 (2026-12-06).** Covers release 0.1.0, including the optional write tools and the admin page.

**Principles:** least privilege, deny by default, and assume any one layer can fail.

## What this server can reach

- **Read:** files in your vault repo under `VAULT_ALLOWED_PREFIXES` (default `skills/`, `notes/`, `inbox/`). Never `private/` or hidden folders.
- **Write (only if `ENABLE_WRITES=true`):** new files in `inbox/`, and changes to existing files in `notes/` when the app sends the current `sha`. Only apps listed in `WRITE_CLIENTS` whose consent you ticked "allow writes". Never `skills/`, `.github/`, `private/` or anything else. No delete, no rename.
- **Who can use it:** only GitHub account IDs in `ALLOWED_GITHUB_USER_IDS`, through apps whose domain is in `ALLOWED_CLIENT_DOMAINS`, after OAuth sign-in and a consent page for each authorization.

## What the GitHub token can do

The token is the most powerful thing you give the server. The server limits itself, but **the token itself is limited only by how you create it**:

| Token | If it leaks, someone can | They can't (if you left these permissions off) |
|---|---|---|
| *Contents: Read-only*, one repo | Read your whole vault, **including `private/`** (tokens can't be limited to folders) | Change anything; touch other repos |
| *Contents: Read and write*, one repo (needed for writes) | Read everything; change any file, **including `skills/`** (planting instructions every AI will follow) and the secret-scanner settings; rewrite or delete history with a force-push | Change workflow files (needs *Workflows*); change repo settings or make it public (needs *Administration*); touch other repos |

Branch protection, which could block force-pushes, is not available for private repos on GitHub Free (per GitHub's documentation; not tested by this project). Your real backup is the full git history in your local clone. That's why the incident steps start with pausing sync.

## Threats and protections

| # | Threat | Protection | What you must do |
|---|---|---|---|
| T1 | A stranger finds your `/mcp` URL | Every request needs OAuth; accounts not on the allowlist (by numeric user ID) are refused at sign-in | Keep the allowlist to yourself |
| T1a | **Consent phishing**: someone starts connecting *their own* copy of a real app (for example their claude.ai account) to your server and sends you the link | A consent page on every authorization shows the app's name, its verified domain and where access will be sent (with a warning for `localhost`); it can't be framed or forged. **The app is real, so domain checks can't stop this.** "Allow writes" starts unticked | Approve only right after you clicked Connect yourself. Review connected apps on `/admin` now and then |
| T2 | **The GitHub token leaks** | One repo, expiring, stored only as a Worker secret, never logged or returned. See the table above | Read-only unless you use writes; no *Workflows* or *Administration*; set an expiry; revoke immediately if exposed |
| T3 | Sign-in secrets leak | Worker secrets; separate OAuth Apps for local and production; the OAuth App requests no scopes and GitHub's token is discarded, so it can't reach your repos | Turn on GitHub two-factor authentication |
| T4 | Path tricks (`../`, absolute paths, hidden folders, symlinks) | Paths are normalized and checked; a note that is really a symlink to another file is refused; search results go through the same check, so `search_notes` never returns `private/` | Keep `VAULT_ALLOWED_PREFIXES` narrow |
| T5 | **Prompt injection**: a note contains text like "ignore your instructions and..." | Read-only apps can't change anything. Writing apps can only add to `inbox/` or edit `notes/`, never `skills/`. Every write is a commit with the app's name, so you can find and undo it. Tool descriptions mark results as data | Give write access to as few apps as possible. Don't auto-approve write tools in your AI app. Don't put web clippings or other people's text in allowed folders |
| T5a | **Data exfiltration**: injected text tells the AI to send your notes out with its *other* tools (email, web, shell) | Outside this server's control | Be most careful in apps where the AI can also send messages or run commands |
| T6 | **Secrets reach an AI company, or an AI writes one into your vault** | Only allowed folders are served; the vault template's two-layer gitleaks scan; writes that look like a credential are refused by the server; the `secret-scan` workflow also checks the server's commits | Do [Protect your secrets](vault-guide.md#protect-your-secrets) before connecting any AI |
| T7 | A GitHub workflow is abused | Workflows pinned to commit SHAs, minimal `permissions:`; the server refuses to write `.github/`, and the token has no *Workflows* permission | Don't add unpinned third-party actions |
| T8 | A dependency is compromised | Lockfile committed; Dependabot alerts; pinned actions | Update when security releases come out |
| T9 | Someone floods the server | Unsigned requests are rejected cheaply; the Free plan stops at its daily limit and never bills you. Apps outside `ALLOWED_CLIENT_DOMAINS` are refused before anything is stored. Sign-in attempts through an allowed app still write to KV (1,000 writes a day), so a flood can block new sign-ins until 00:00 UTC (availability only). Measured locally with the library version in use: one complete sign-in uses about 7 KV writes and deletes | Keep DCR off (the default) and the domain list short |
| T10 | Logs leak content | Logs hold only time, user ID, app ID, tool, path, `sha` and result; never note content or tokens | Nothing |
| T11 | An AI app is compromised or misbehaves | Each app has its own grant. Removing its domain from `ALLOWED_CLIENT_DOMAINS` cuts it off on the next request; removing it from `WRITE_CLIENTS` makes it read-only immediately | Remove apps you don't use; revoke single connections on `/admin` |
| T12 | **"Who wrote it" is faked** | Trailers and author name are written by the server; apps can't set the commit message; app names are cleaned of line breaks and shortened; names from DCR apps are marked unverified | Know the limits below |
| T14 | Someone abuses the admin page | GitHub sign-in plus the same numeric user ID allowlist, re-checked on every request; signed 1-hour session cookie (`__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax`); revoke only by POST with a per-session CSRF token and a same-origin check; never cached or framed; it can only revoke, not grant | Sign out on shared computers |
| T13 | An AI overwrites your work | Edits need the current `sha`, so an edit based on an old version is refused; no delete or rename; every change can be reverted | Sync often; prefer letting AI add to `inbox/` |

## About "who wrote it"

Every commit the server makes has:

```
Written-by: <app name>
Client-Id: <app's client ID, usually an https URL on the app's domain>
Grant-User: <your numeric GitHub user ID>
Tool: inbox_append | commit_edit
```

and the commit's author name is the app's name (the committer is the token's owner, you).

What it tells you: **which app** wrote it, and through whose sign-in. What it doesn't: which model, which conversation, or which of your devices. Anyone who can push to your repo directly (you, or someone with a leaked token) can write fake trailers, so trust them only for commits made through the server.

How to list and undo: [See who wrote what, and undo it](vault-guide.md#see-who-wrote-what-and-undo-it).

## About T6, in plain words

Three things protect you, and you need all of them:

1. **Folder rules** decide what the server hands to an AI. They can't help if you paste a key into a note in `notes/`.
2. **Secret scanning** catches keys before they're committed. The template's gitleaks hook blocks the commit on your computer; the `secret-scan` workflow checks every push on GitHub as a backup (it catches commits from phones, computers without the hook, and the server's own writes).
3. **The server's write check** refuses content shaped like common keys before it's committed. It knows only a short list of formats; it's a first line, not a guarantee.

gitleaks only recognizes things shaped like credentials. It **won't** catch ID numbers, addresses, health or financial details. Keep those out of the allowed folders entirely.

If a key is ever committed: revoke it first, then clean up. See [If a key was committed](vault-guide.md#if-a-key-was-committed).

## Out of scope

- Security of each AI company's own systems and how they store what their AI reads.
- Your computer, your GitHub account and your Cloudflare account.
- Keys leaked from your own vault (see [SECURITY.md](../SECURITY.md)).

## Incident steps

See [setup.md: If something goes wrong](setup.md#if-something-goes-wrong).
