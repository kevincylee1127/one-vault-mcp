# Vault guide

> **Draft (updated 2026-12-09).** Placeholders: `<owner>`.

This guide gets you from nothing to a private vault that this server can read, and, if you turn on writes, add to. If you already have an Obsidian vault in a private GitHub repo, skim [Folder rules](#3-folder-rules) and do [Protect your secrets](#protect-your-secrets), then go to [docs/setup.md](setup.md).

Contents

1. [What a vault is](#1-what-a-vault-is)
2. [Create your vault](#2-create-your-vault)
3. [Folder rules](#3-folder-rules)
4. [Writing a good skill](#4-writing-a-good-skill)
5. [Writing notes an AI can use](#5-writing-notes-an-ai-can-use)
6. [What never to store](#6-what-never-to-store)
7. [Protect your secrets](#protect-your-secrets)
8. [Sync with GitHub](#8-sync-with-github)
9. [Check it works](#9-check-it-works)
10. [See who wrote what, and undo it](#see-who-wrote-what-and-undo-it)
11. [Next steps](#11-next-steps)

## 1. What a vault is

A vault is just a folder of markdown (`.md`) files. [Obsidian](https://obsidian.md) is a good editor for it, but any text editor works. Obsidian keeps its own settings in a hidden `.obsidian/` folder; this server never reads it.

Your vault lives in a **private** GitHub repo. The server reads it through the GitHub API with a token limited to that repo, and only returns files from the folders you allow. If you turn on writes, apps you choose can add notes to `inbox/` and edit notes in `notes/`; each change is a normal git commit.

## 2. Create your vault

**Option A: from the template (recommended)**

1. Open [`one-vault-template`](https://github.com/<owner>/one-vault-template).
2. Click **Use this template**, then **Create a new repository**.
3. Choose **Private**. This matters: a public vault is readable by anyone.
4. Clone it to your computer and open the folder in Obsidian ("Open folder as vault").

No **Use this template** button? It only appears when the template repo is marked as a template. **If you maintain the template or a fork of it:** open that repo → **Settings** → **General** → tick **Template repository**. Otherwise, ask the owner, or use Option B with a copy of the template's files.

You get this structure:

```
skills/
  example-weekly-review.md
  example-email-reply.md
  _index.json            generated automatically, don't edit
notes/
  example-note.md
inbox/
  README.md              notes added by AI apps land here (if you turn on writes)
private/
  README.md              this folder is never served to an AI
.github/workflows/
  skills-index.yml       builds skills/_index.json
  secret-scan.yml        scans every push for leaked keys
.pre-commit-config.yaml  local secret scan before each commit
.gitleaks.toml           scanner settings
.gitignore
README.md
```

Delete or replace the example files whenever you like.

**Option B: an existing vault**

1. Make sure the repo is **private**.
2. Create `skills/` and `notes/` at the root (and `inbox/` if you'll use writes), and move what you want AI to read into them.
3. Copy `.github/workflows/skills-index.yml`, `.github/workflows/secret-scan.yml`, `.pre-commit-config.yaml` and `.gitleaks.toml` from the template into the same paths.
4. Add the template's `.gitignore` lines to yours.
5. Do [Protect your secrets](#protect-your-secrets), including the full history scan. An existing vault is the most likely place for an old key to be hiding.

## 3. Folder rules

| Folder | AI can read? | AI can write? (only if writes are on) | Use it for |
|---|---|---|---|
| `skills/` | Yes | **Never** | Instructions you want every AI to follow. Only you change them |
| `notes/` | Yes | Edit existing notes only, with the current `sha` | Knowledge you want every AI to be able to look up |
| `inbox/` | Yes (default) | Add new notes only, never overwrite | Where apps put new notes for you to review, keep, move or delete |
| `private/` | **Never** | **Never** | Personal notes you keep in the vault but never want served |
| Anything else | No (unless you add it to `VAULT_ALLOWED_PREFIXES`) | **Never** | Your own files |
| `.obsidian/`, `.git/`, `.github/`, `.claude/`, `.trash/` | **Never** | **Never** | Blocked by the server whatever the settings |
| `.mcp-audit/` | **Never** | **Never** by AI; the server itself adds one line per permission change | The permission audit log (who allowed or removed writes and admin, and when). Don't edit it; read it on `/admin` or with `git log -- .mcp-audit` |

The readable folders are set by `VAULT_ALLOWED_PREFIXES` (see [configuration](configuration.md)). The writable folders are fixed. No app can delete or rename anything. Only `.md` files are served, and symlinks are refused.

**Reviewing the inbox:** move notes you want to keep from `inbox/` into `notes/` (or wherever you like) yourself, and delete the rest. Moving is your job on purpose: AI can't create files in `notes/`.

> **Important:** `private/` keeps notes away from the AI, but they are still in the same repo, and the server's token can technically read the whole repo. For anything truly sensitive, use a password manager or a separate repo the token has no access to.

## 4. Writing a good skill

One skill per file: `skills/<name>.md`. Subfolders inside `skills/` are not supported.

Every skill starts with front matter:

```markdown
---
name: weekly-review
description: Run my Friday weekly review and produce a one-page summary.
---
```

- `name`: lowercase letters, digits and hyphens only (`a-z`, `0-9`, `-`), up to 64 characters, and **exactly the same as the file name** without `.md`.
- `description`: one line, ideally under 200 characters. This is what the AI sees in `list_skills` when deciding whether the skill applies, so say *when* to use it.

Then write the body for a reader that takes you literally. Different AI models will read the same skill, so be explicit:

```markdown
## When to use
When I ask for my weekly review, or on Fridays when I say "wrap up the week".

## Steps
1. Ask me for this week's three biggest wins and one thing that slipped.
2. ...

## Output format
A heading per section, at most 10 bullets in total.

## Example
...

## Don't
- Don't invent tasks I didn't mention.
```

After you push, the `skills-index` workflow rebuilds `skills/_index.json`. If the workflow fails, it names the file with the problem: missing front matter, a `name` that doesn't match the file name, an invalid character, or a duplicate name.

Test each new skill on at least two different AI apps.

## 5. Writing notes an AI can use

- One topic per note, with a clear title as the file name.
- Put the important fact near the top; the AI may only read the start.
- Use plain markdown. Obsidian `[[links]]` are fine, but the AI sees them as text.
- Date anything that changes, in `YYYY-MM-DD` form.

## 6. What never to store

Never put these in `skills/`, `notes/` or `inbox/`, and never ask an AI to save them:

- Passwords, API keys, tokens, private keys, recovery codes
- ID or passport numbers, bank and card details, tax and medical records
- Other people's private information you don't have the right to share

**Why:** every note an AI reads through this server is sent to that AI's company and may be kept under their policies. A private repo does not change that.

<a id="protect-your-secrets"></a>

## 7. Protect your secrets

**Do this before you connect any AI to your vault.** It takes about five minutes.

### Why this matters

- **Anything an AI reads is sent to that AI's company.** If a note in `skills/` or `notes/` contains an API key, token or password, the next AI that reads the note receives it too.
- **Git never forgets.** Once a key is committed and pushed, deleting it in a later commit does not remove it. It stays in the history.
- **GitHub won't catch it for you.** On the GitHub Free plan, secret scanning and push protection only run on *public* repositories. Your vault is private, so nothing checks it unless you set it up.

This guide uses [gitleaks](https://github.com/gitleaks/gitleaks), a free, open-source (MIT) secret scanner, in two layers:

| Layer | When it runs | What it does |
|---|---|---|
| 1. Pre-commit hook (on your computer) | Before every commit | Blocks the commit, so the key never enters git history. **This is the one that prevents leaks.** |
| 2. `secret-scan` workflow (on GitHub) | On every push, and once a day | A safety net for commits the hook missed: a new computer without the hook, a phone, a skipped check, or a note written by an AI app through the server. When it fails, the key is already in history. Go to [If a key was committed](#if-a-key-was-committed). |

The server also refuses AI writes that look like common keys, before they're committed. It knows only a short list of formats, so the two layers above still matter.

If you created your vault from the template, the config files and the workflow are already there. You only need to do steps 1 to 3 below on each computer you commit from.

### 1. Install the tools

macOS (Homebrew):

```bash
brew install pre-commit gitleaks
```

Other systems: install [pre-commit](https://pre-commit.com/#install) and download gitleaks from its [releases page](https://github.com/gitleaks/gitleaks/releases).

### 2. Turn on the hook

In your vault folder:

```bash
pre-commit install
pre-commit autoupdate --freeze
```

`--freeze` pins the hook to an exact commit instead of a tag that could be moved.

Check it: `pre-commit run --all-files` should end with `Passed` for gitleaks.

> Not using the template? Copy `.pre-commit-config.yaml` and `.gitleaks.toml` from [`one-vault-template`](https://github.com/<owner>/one-vault-template) into the root of your vault, and `.github/workflows/secret-scan.yml` into the same path.

### 3. Scan your existing history once

The hook only checks new commits. If your vault already has history, scan all of it:

```bash
gitleaks git -v --redact
```

- `no leaks found`: you're done.
- Findings: follow [If a key was committed](#if-a-key-was-committed) for each one.

### 4. Confirm the GitHub workflow

Push any change, then open your vault repo on GitHub → **Actions** → **secret-scan**. It should be green. If it fails, GitHub emails you.

### When a commit is blocked

You'll see something like:

```
Detect hardcoded secrets.................................................Failed
```

1. Open the file and line gitleaks reports.
2. Move the secret out of your vault: into a password manager, or a repo your server token cannot read. A folder like `private/` keeps it away from the AI, but it is still in the same git repo.
3. Commit again.

**Obsidian Git users:** if an automatic commit is blocked, Obsidian Git shows an error. Your note is still saved on your computer; fix it and the next commit will go through.

### False positives

Long hashes, UUIDs or embedded images can look like keys. Only after you're sure it isn't a secret:

- Add `gitleaks:allow` as a comment at the end of that line, or
- Add the finding's `Fingerprint` (shown in the report) to a `.gitleaksignore` file in the vault root.

Don't make `SKIP=gitleaks git commit` a habit. The GitHub workflow will still flag it.

### Phones and other devices

Obsidian Git on mobile may not run git hooks <!-- TODO: verify -->. Commits from your phone are only checked by the GitHub workflow (layer 2), after the push. Avoid pasting credentials into notes on your phone. The Git credential Obsidian Git uses on your phone can usually write to your vault: make it a fine-grained token limited to the vault repo, separate from the server's token.

### If a key was committed

1. **Revoke or rotate the key first**, in the service that issued it. This is the step that actually protects you; cleaning git history does not.
2. If the file was in `skills/` or `notes/`, assume an AI has already read it.
3. Remove the key from the file and commit.
4. Optional: rewrite history to remove it (for example with [`git filter-repo`](https://github.com/newren/git-filter-repo)), force-push, then re-clone on every device. With the key already revoked, this is cleanup, not protection.

### What gitleaks can't catch

gitleaks looks for things shaped like credentials. It won't recognize ID numbers, addresses, medical or financial details. Keep those out of `skills/` and `notes/` entirely.

### Keep it up to date

Every few months: run `pre-commit autoupdate --freeze`, and update the gitleaks version in `secret-scan.yml` when the template releases a new one (see its CHANGELOG).

## 8. Sync with GitHub

**With Obsidian**

1. In Obsidian, open **Settings → Community plugins**, then install and enable **Obsidian Git**.
2. In its settings, turn on automatic commit-and-sync with an interval (for example every 10 minutes) and **pull on startup**.
3. Make sure Git on your computer can push to your private repo (sign in with GitHub CLI or an SSH key).

If an automatic commit is blocked by the secret scanner, Obsidian Git shows an error. See [When a commit is blocked](#when-a-commit-is-blocked).

The `skills-index` workflow commits `skills/_index.json` back to the repo, and AI apps with write access commit to `inbox/` and `notes/`. So your computer will often need to pull. Obsidian Git's automatic pull handles this.

**If AI apps write to your vault:**

- Sync often (for example every 5 to 10 minutes) and turn on **pull on startup**, so you're rarely editing an old version.
- If you and an app changed the same note before you synced, the next pull can stop with a **merge conflict**. Nothing is lost: open the note, keep the parts you want, remove the conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`), and commit.
- **Never force-push** your vault (turn off any force-push option). A force-push can erase commits, including the ones that tell you who wrote what.

**Without Obsidian:** use `git pull`, `git add`, `git commit` and `git push` as usual. The pre-commit hook works the same way.

## 9. Check it works

1. Push a change.
2. On GitHub, open your vault repo, then **Actions**. Both **skills-index** and **secret-scan** should be green.
3. Open `skills/_index.json` on GitHub and check your skills are listed.
4. Run `pre-commit run --all-files` locally; gitleaks should report `Passed`.

<a id="see-who-wrote-what-and-undo-it"></a>

## 10. See who wrote what, and undo it

Only relevant if you turned on writes. Every change the server makes is one commit:

- **Author:** the app's name with an address that can never receive mail, built from the app's domain, for example `Claude Code <claude.ai@one-vault-mcp.invalid>`. GitHub accepts it (checked live on 2026-12-09). The committer is you, the token's owner, because the commit is made with your token.
- **Message:** written by the server, never by the AI, like this:

```
notes: edit notes/project-ideas.md

Written-by: Claude Code
Client-Id: https://<app-domain>/<app-metadata-path>
Grant-User: 583231
Tool: commit_edit
```

`Client-Id` identifies the app exactly; use it (not the name) when searching. `Grant-User` is the GitHub user ID that signed in. `Tool` is `inbox_append` or `commit_edit`.

### See what apps wrote

On GitHub: open your vault repo → **Commits**. Commits by apps show the app's name as author.

On your computer, in the vault folder:

```bash
git pull

# every change made through the server, newest first
git log --date=short --format='%h %ad %an: %s' --grep='^Client-Id: '

# only one app (copy its Client-Id from any of its commits)
git log --oneline -F --grep='Client-Id: https://<app-domain>/<app-metadata-path>'

# one app, since a date
git log --oneline --since=2026-12-01 -F --grep='Client-Id: https://<app-domain>/<app-metadata-path>'

# what a commit changed
git show <commit>
```

### Undo what one app wrote

`git revert` makes a new commit that undoes an old one. History stays intact.

```bash
git pull

# 1. Check the list first. Add --since=<date> to limit it.
git log --oneline -F --grep='Client-Id: https://<app-domain>/<app-metadata-path>'

# 2. Undo all of them, newest first (git log already lists newest first)
git revert --no-edit $(git log --format=%H -F --grep='Client-Id: https://<app-domain>/<app-metadata-path>')

# 3. Publish the undo
git push
```

To undo a single commit: `git revert <commit>`.

If you changed the same lines yourself after the app did, `git revert` stops with a conflict. Fix the file, then `git add <file>` and `git revert --continue`. To give up and go back to where you were: `git revert --abort`.

A note the app added to `inbox/` is undone by deleting the file (reverting its commit does the same).

### What it can't tell you

- Which model or conversation inside the app made the change, or which of your devices it came from.
- Anything about commits made outside the server: anyone who can push to your repo directly can type these lines by hand. Your own commits have no trailers.

## 11. Next steps

Deploy the server and connect your AI apps: [docs/setup.md](setup.md).
