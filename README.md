# one-vault-mcp

> **Status: pre-1.0 (v0.2.x, unreleased).** Read-only by default: no AI can change your vault until you turn writes on yourself. Tested live on Cloudflare Workers Free with Claude Code (2026-12-09) and Claude Desktop (2026-12-11): read-only tools, writes (`inbox_append`, `commit_edit`) and `/admin`; and with the Gemini app (2026-12-12): read-only tools. Not yet tested live: ChatGPT, Cursor, writes from Gemini, the MCP admin role and how fast a revoke takes effect. Expect changes before 1.0.

One memory for every AI. A self-hosted remote MCP server that lets Claude Code, claude.ai, ChatGPT, the Gemini app, Cursor and other MCP clients use the same notes and skills from **your own private Obsidian vault**, and lets the apps you choose add and edit notes safely.

```
Obsidian vault (local markdown files)
   |  git push / pull (e.g. the Obsidian Git plugin)
   v
Private GitHub repo         your notes stay yours, with full version history
   |  GitHub API, fine-grained token limited to this one repo
   v
Cloudflare Worker           this project: sign-in, consent, folder rules, MCP tools
   |  Streamable HTTP at /mcp
   v
Claude Code, claude.ai, ChatGPT, Cursor, ...
```

## Which apps work

| App | How it connects | Easiest way to set it up | Limits | Tested live |
|---|---|---|---|---|
| Claude Code | Signs in by itself (client ID URL) | `claude mcp add --transport http vault https://<worker>.<subdomain>.workers.dev/mcp`, then `/mcp` → authenticate | None known | Yes, read and write (2026-12-09) |
| claude.ai, Claude Desktop, Claude mobile | Signs in by itself (client ID URL) | claude.ai → Settings → Connectors → Add custom connector → paste `https://<worker>.<subdomain>.workers.dev/mcp` | Free plan: one custom connector. Add it on the web; it then shows in Desktop and mobile | Desktop, read and write (2026-12-11). Web and mobile not yet |
| Gemini app | Registers itself, Google only (`ENABLE_DCR=google`) | Set `ENABLE_DCR=google`, then gemini.google.com → add a custom app → paste `https://<worker>.<subdomain>.workers.dev/mcp` → Allow → sign in with GitHub | Google allows it only for people 18+ in the US, personal Google account, Gemini in English, Gemini History on. Add on the web only (then works on mobile). Each sign-in stores one small record (uses the daily KV write limit). Gemini asks you to confirm each write | Yes, read-only (2026-12-12). Writes not yet |
| ChatGPT | Signs in by itself (client ID URL) | ChatGPT on the web → add a custom connector → paste `https://<worker>.<subdomain>.workers.dev/mcp` | Depends on your plan: Free and Go can't; Pro read-only; Business, Enterprise, Edu full. Its token step (`private_key_jwt`) is untested | Not yet |
| Cursor | Needs open registration | Only with `ENABLE_DCR=true` (lets anyone register an app; read the warning first) | Can't be added by hand: it calls back to `http://localhost` | Not yet (local simulation only) |

The simplest path for everyone: set up the server with Claude Code (it can run the commands for you), test it there, then add the other apps one by one. Details for each app: [setup step 8](docs/setup.md#8-connect-other-ai-apps). App rules change often; each section says when it was last checked.

## Set it up with an AI assistant

New to this? You can set it up step by step with an AI assistant. Best is a coding agent that can run commands on your computer (Claude Code, Codex, Cursor). A chat AI in a browser (ChatGPT, Gemini, claude.ai) can only explain and hand you one command at a time to run yourself. Follow **[docs/ai-assisted-setup.md](docs/ai-assisted-setup.md)**. It has:

- what you need first (free GitHub and Cloudflare accounts, Node.js 22 or newer)
- a starter prompt to copy into your AI
- small checkpoints, each with who does it, the exact commands, how to verify, when to stop, and common errors

The AI types and explains. You click the approve buttons and **type every secret yourself**. Never paste a token or key into an AI chat.

AI assistants that open this repo start with **[AGENTS.md](AGENTS.md)**. It says what the project is, which guide to follow, and the rules the AI must keep.

## Why

- **Same memory everywhere.** Write a skill once; every connected AI can use it.
- **No lock-in.** Your vault is plain markdown in your own GitHub repo.
- **Free to run.** Fits the Cloudflare Workers Free plan and GitHub Free for personal use. Some AI apps only allow custom MCP servers on certain plans; see [Clients](docs/setup.md#8-connect-other-ai-apps).
- **Safe by default.** Writing is off until you turn it on, and even then every new connection starts read-only and must be approved one by one; writes go only to `inbox/` and `notes/`, and every change is a git commit you can undo.

## Features

| Tool | What it does | Who can use it |
|---|---|---|
| `list_skills` | List your skills (name and one-line description) | Every signed-in app |
| `get_skill(name)` | Get one skill's full text | Every signed-in app |
| `search_notes(query)` | Search notes by content and file name | Every signed-in app |
| `list_notes(dir?)` | List notes, optionally in one folder | Every signed-in app |
| `read_note(path)` | Read one note (also returns its `sha`) | Every signed-in app |
| `inbox_append(content, title?)` | Add a **new** note to `inbox/`. Never overwrites | Apps you allowed to write |
| `begin_edit(path)` / `commit_edit(path, content, sha)` | Edit an **existing** note in `notes/`. Refused if the note changed since it was read | Apps you allowed to write |
| `list_grants`, `approve_write`, `revoke_grant`, `grant_admin`, `revoke_admin` | Manage connections from an admin AI (off by default) | Admin connections only; invisible to everyone else |

- **Folder rules.** Only files under the allowed folders (default `skills/`, `notes/`, `inbox/`) are returned. `private/`, `.git/`, `.github/`, `.obsidian/`, `.claude/` and `.trash/` are never read or written. AI can never write to `skills/`. There is no delete or rename.
- **Per-connection write access.** Writes are off by default (`ENABLE_WRITES=false`). When you turn them on, every new connection still starts read-only. You allow writes for one connection at a time: on `/admin`, or (if you turn on admin tools) by telling your admin AI the one-time code shown after you sign in. Connections without write access don't even see the write tools.
- **Optional admin AI.** With `ENABLE_MCP_ADMIN=true`, the app in `BOOTSTRAP_ADMIN_CLIENTS` (for example Claude Code) can list connections, approve writes with the code, revoke connections, and ask for another app to become admin (you confirm that on `/admin`). It can't approve itself, can't make itself admin, and can't remove the last admin. Every change is logged in your vault. Read the warning below first.
- **Who wrote what.** Every change the server makes is a commit authored by the app's name, with trailers such as `Written-by: Claude Code` and `Client-Id: <app id>`. You can list or undo everything one app wrote with ordinary git commands: [See who wrote what](docs/vault-guide.md#see-who-wrote-what-and-undo-it).
- **Secret checks.** Writes that look like a password or API key are refused, and your vault's own secret scanner checks every push.
- **Admin page.** `https://<worker>.<subdomain>.workers.dev/admin` (GitHub sign-in, only the accounts in `ALLOWED_GITHUB_USER_IDS`): see which apps are connected and what each may do; allow or remove writes; confirm admin requests; revoke one connection; turn every admin AI off at once in an emergency; see the permission audit log and recent writes.

## Admin tools: read this first

The admin tools change who can write to your vault. An AI that reads your notes or the web can be fooled by text written to look like instructions ("prompt injection"). The server blocks the worst cases (codes are never visible to the AI, an AI can't approve itself, admin promotions need you on `/admin`), but you are the last check:

- **Never auto-allow the admin tools** (`approve_write`, `revoke_grant`, `grant_admin`, `revoke_admin`) in an app that asks before each tool call. Keep "ask every time" on for them, read what the AI is about to do, and say no if you didn't ask for it.
- **Use an app that asks before each tool call as your admin.** Hosted or web apps may run tools without asking you each time; don't put those in `BOOTSTRAP_ADMIN_CLIENTS` or make them admins.
- **Give a pairing code only to your admin AI, only for a connection you just made yourself.** Never paste a code into a note.
- If an admin AI behaves strangely: on `/admin`, press **Turn MCP admin OFF for everyone**, then revoke its connection. See [If something goes wrong](docs/setup.md#if-something-goes-wrong).

## Quick start

You need a GitHub account with two-factor authentication, a Cloudflare account (Free plan), Node.js 22 or newer, Git, and Python (for the `pre-commit` secret scanner) plus `gitleaks`. This is the order that worked in the live test; [docs/setup.md](docs/setup.md) has every step in full.

1. **Create your vault.** From [`one-vault-template`](https://github.com/kevincylee1127/one-vault-template): **Use this template** → **Create a new repository** → **Private**. Turn on secret scanning (`pre-commit install`, then `gitleaks git -v --redact`) before connecting any AI. See [docs/vault-guide.md](docs/vault-guide.md).
2. **Create the KV namespace and deploy** (no secrets yet; you need the Worker URL):
   ```bash
   git clone https://github.com/kevincylee1127/one-vault-mcp.git
   cd one-vault-mcp
   npm ci
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV    # paste the ID into wrangler.jsonc
   npx wrangler deploy                          # prints https://<worker>.<subdomain>.workers.dev
   ```
3. **Find your numeric GitHub user ID:** open `https://api.github.com/users/<your-github-user>` and copy `"id"` (the number, not the login).
4. **Create a GitHub OAuth App:** Homepage = your Worker URL; callback URLs = `<worker-url>/callback` **and** (via **Add callback URL**) `<worker-url>/admin/callback`, both exact, wildcard matching off.
5. **Create a fine-grained token:** only your vault repo, *Contents: Read-only*, with an expiry date. Nothing else.
6. **Set every setting**, then open `<worker-url>/admin` and sign in:
   ```bash
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler secret put VAULT_REPO               # <your-github-user>/<your-vault-repo>
   npx wrangler secret put ALLOWED_GITHUB_USER_IDS  # the number from step 3
   npx wrangler secret put ALLOWED_CLIENT_DOMAINS   # claude.ai
   ```
   Until they're all set, the sign-in pages show **Setup incomplete** and name what's missing.
7. **Connect Claude Code and test:**
   ```bash
   claude mcp add --transport http vault https://<worker>.<subdomain>.workers.dev/mcp
   ```
   Then `/mcp` in Claude Code → authenticate → approve the consent page and GitHub. Check `list_skills`, `read_note`, `search_notes`, that `private/` is refused, and that there are no write tools. Then add to your custom instructions or `CLAUDE.md`:

   > Before answering, call `list_skills`. If a skill matches the task, call `get_skill` and follow it.

Want an app to write? Read [Turn on writes](docs/setup.md#10-turn-on-writes-optional) first. In short: token → *Contents: Read and write*; `ENABLE_WRITES=true`; **Allow writes** for that one connection on `/admin`; then reconnect in the app so it reloads its tools. Want an admin AI? Read [Admin tools: read this first](#admin-tools-read-this-first).

Full guide, with every variable, each client, maintenance, troubleshooting and uninstall: **[docs/setup.md](docs/setup.md)**.

Prefer to let an AI assistant help? See [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md). You still create the GitHub token and OAuth App yourself, and you never paste secrets into an AI chat.

## Security and privacy

- Your vault repo stays **private**. The server only returns files under the allowed folders.
- **Anything an AI reads is sent to that AI's company.** Keep passwords, keys, ID numbers and financial notes out of your vault, ideally in a password manager or a separate repo the token cannot read.
- **Scan for secrets before you commit.** The vault template ships a two-layer gitleaks setup (a local pre-commit hook and a GitHub workflow). See [Protect your secrets](docs/vault-guide.md#protect-your-secrets).
- Every request must be signed in through OAuth. Each app gets a consent page showing who it is and where access will be sent; only app domains you allow, and only the GitHub account IDs on your allowlist, get in. Approve a consent page only right after you started connecting that app yourself.
- Logs hold metadata only (tool, path, app, result), never note content or tokens. One-time sign-in codes are redacted from the server's own logs, and `wrangler.jsonc` tells Cloudflare to drop query strings from its request logs (`observability.redact_query_string`).
- With writes on, the GitHub token can change your vault. Read what that means in [docs/threat-model.md](docs/threat-model.md). Report vulnerabilities via [SECURITY.md](SECURITY.md).

## Limits

- The server only sees what has been pushed to GitHub, not unsynced local edits. Notes an AI writes appear in Obsidian after your next pull.
- If you and an AI change the same note before you sync, you may get a merge conflict to resolve by hand.
- "Who wrote it" identifies the app (for example Claude Code), not the model or the conversation.
- Each AI's built-in memory stays separate; this adds a shared layer on top.
- Not every app can connect. See [Which apps work](#which-apps-work): the Gemini app is limited by Google to some users and needs `ENABLE_DCR=google`, ChatGPT depends on your plan, and Cursor needs open registration.
- An AI only reads your vault when it calls a tool, so the instruction in Quick start step 7 matters.
- Search reads up to 300 notes itself (100 KB each, 1 MB in total). In a bigger vault the rest is searched with GitHub's code search, which may miss notes; the answer then says `partial: true`. See [Search](docs/configuration.md#search).

## Documentation

| Document | For |
|---|---|
| [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md) | Setting it up step by step with an AI assistant |
| [docs/vault-guide.md](docs/vault-guide.md) | Building a vault: folders, skills, notes, protecting secrets, syncing, seeing and undoing AI changes |
| [docs/setup.md](docs/setup.md) | Deploying, connecting clients, turning on writes, maintenance, troubleshooting, uninstall |
| [docs/configuration.md](docs/configuration.md) | Every setting and secret |
| [docs/threat-model.md](docs/threat-model.md) | Risks and protections |
| [SECURITY.md](SECURITY.md) | Reporting a vulnerability |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Developing this project |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## Credits

Path rules and storage design inspired by [wakita181009/vault-mcp](https://github.com/wakita181009/vault-mcp) (MIT; this project contains no code copied from it); design ideas from [santiagopoli/obsidian-vault-mcp](https://github.com/santiagopoli/obsidian-vault-mcp). Sign-in by [cloudflare/workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider). Secret scanning by [gitleaks](https://github.com/gitleaks/gitleaks) (MIT).

## License

[MIT](LICENSE). Copyright (c) 2026 Kevin Lee.
