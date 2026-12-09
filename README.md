# <project-name>

> **Status: pre-1.0 (v0.2.0, unreleased).** Read-only by default: no AI can change your vault until you turn writes on yourself. Tested read-only on a real Cloudflare Workers Free deployment with Claude Code on 2026-12-09; writes, the admin AI and other clients are not yet tested live. Expect changes before 1.0. The project name, owner and links are placeholders. The license is not decided yet (see [License](#license)).

One memory for every AI. A self-hosted remote MCP server that lets Claude Code, claude.ai, ChatGPT, Cursor and other MCP clients use the same notes and skills from **your own private Obsidian vault**, and lets the apps you choose add and edit notes safely.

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

## Set it up with an AI assistant

New to this? You can set it up step by step with an AI assistant such as Claude Code or ChatGPT. Follow **[docs/ai-assisted-setup.md](docs/ai-assisted-setup.md)**. It has:

- what you need first (free GitHub and Cloudflare accounts, Node.js 22 or newer)
- a starter prompt to copy into your AI
- small checkpoints, each with a command, a check, and common fixes

The AI types and explains. You click the approve buttons and **type every secret yourself**. Never paste a token or key into an AI chat.

## Why

- **Same memory everywhere.** Write a skill once; every connected AI can use it.
- **No lock-in.** Your vault is plain markdown in your own GitHub repo.
- **Free to run.** Fits the Cloudflare Workers Free plan and GitHub Free for personal use. Some AI apps only allow custom MCP servers on certain plans; see [Clients](docs/setup.md#5-connect-your-ai-clients).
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

You need a GitHub account with two-factor authentication, a Cloudflare account (Free plan), Node.js 22 or newer, Git, and Python (for the `pre-commit` secret scanner) plus `gitleaks`.

1. **Prepare your vault.** No vault yet? Create one from [`<project-name>-vault-template`](https://github.com/<owner>/<project-name>-vault-template) ("Use this template", then choose **Private**). Already have one? Add `skills/`, `notes/` and the two workflows. Guide: [docs/vault-guide.md](docs/vault-guide.md).
2. **Protect your secrets.** GitHub doesn't scan private repos for leaked keys on the Free plan, so turn on the scanner that comes with the template: `pre-commit install`, then a first full scan with `gitleaks git -v --redact`. Do this before connecting any AI. See [Protect your secrets](docs/vault-guide.md#protect-your-secrets).
3. **Create a GitHub token.** Fine-grained personal access token, only your vault repo, with an expiry date. *Contents: Read-only* if you only want reading; *Contents: Read and write* if you will turn on writes. Nothing else. See [step 2](docs/setup.md#2-create-the-github-token).
4. **Deploy the server.**
   ```bash
   git clone https://github.com/<owner>/<project-name>.git
   cd <project-name>
   npm install
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV    # paste the ID into wrangler.jsonc
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler secret put VAULT_REPO            # <your-name>/<your-vault-repo>
   # plus the OAuth App secrets, your GitHub user ID and the app domains you allow:
   # see docs/setup.md#3-deploy-the-server
   npx wrangler deploy
   ```
5. **Test it.** Run `npx @modelcontextprotocol/inspector`, connect to `https://<worker>.<subdomain>.workers.dev/mcp`, approve the consent page, sign in with GitHub, and call `list_skills`.
6. **Connect your AI and tell it to use the vault.** For example, Claude Code:
   ```bash
   claude mcp add --transport http vault https://<worker>.<subdomain>.workers.dev/mcp
   ```
   Then add to your custom instructions or `CLAUDE.md`:

   > Before answering, call `list_skills`. If a skill matches the task, call `get_skill` and follow it.

Want an app to write? Read [Turn on writes](docs/setup.md#7-turn-on-writes-optional) first. Want an admin AI? Read [Admin tools: read this first](#admin-tools-read-this-first).

Full guide, with every variable, each client, maintenance, troubleshooting and uninstall: **[docs/setup.md](docs/setup.md)**.

Prefer to let an AI assistant help? See [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md). You still create the GitHub token and OAuth App yourself, and you never paste secrets into an AI chat.

## Security and privacy

- Your vault repo stays **private**. The server only returns files under the allowed folders.
- **Anything an AI reads is sent to that AI's company.** Keep passwords, keys, ID numbers and financial notes out of your vault, ideally in a password manager or a separate repo the token cannot read.
- **Scan for secrets before you commit.** The vault template ships a two-layer gitleaks setup (a local pre-commit hook and a GitHub workflow). See [Protect your secrets](docs/vault-guide.md#protect-your-secrets).
- Every request must be signed in through OAuth. Each app gets a consent page showing who it is and where access will be sent; only app domains you allow, and only the GitHub account IDs on your allowlist, get in. Approve a consent page only right after you started connecting that app yourself.
- With writes on, the GitHub token can change your vault. Read what that means in [docs/threat-model.md](docs/threat-model.md). Report vulnerabilities via [SECURITY.md](SECURITY.md).

## Limits

- The server only sees what has been pushed to GitHub, not unsynced local edits. Notes an AI writes appear in Obsidian after your next pull.
- If you and an AI change the same note before you sync, you may get a merge conflict to resolve by hand.
- "Who wrote it" identifies the app (for example Claude Code), not the model or the conversation.
- Each AI's built-in memory stays separate; this adds a shared layer on top.
- An AI only reads your vault when it calls a tool, so the instruction in Quick start step 6 matters.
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

Not decided yet (MIT or Apache-2.0). There is no `LICENSE` file yet; until one is added, no license is granted. Do not publish or redistribute until it is.
