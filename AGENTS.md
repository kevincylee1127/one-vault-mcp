# AGENTS.md

Instructions for any AI assistant (Claude Code, ChatGPT, Cursor, Codex, ...) that opens this repo.

## What this project is

`one-vault-mcp` is a self-hosted remote MCP server on Cloudflare Workers (Free plan). It lets a person's AI apps read, and optionally write, the notes and skills in their own **private** Obsidian vault on GitHub. It is pre-1.0 (v0.2.x) and **read-only by default**. Code: TypeScript in `src/`; tests: Vitest in `test/`. Overview: [README.md](README.md).

## What to do

- **The human wants to set it up:** follow [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md) checkpoint by checkpoint, from checkpoint 0, in order. Do each checkpoint's Verify step and wait for the human's OK before the next one. Background for humans: [docs/setup.md](docs/setup.md). Every setting: [docs/configuration.md](docs/configuration.md).
- **The human wants to change the code or docs:** follow [CONTRIBUTING.md](CONTRIBUTING.md). Before saying a change is done, run both and make sure they pass:
  ```bash
  npm test           # vitest, inside workerd
  npx tsc --noEmit   # type check
  ```
  Security issues go to [SECURITY.md](SECURITY.md), not public issues.

## Hard rules

These always apply. The full list for setup is in [docs/ai-assisted-setup.md](docs/ai-assisted-setup.md#hard-rules-for-the-ai).

1. **Never see a secret.** Never ask the human to paste a token, client secret, password or key into the chat. Never run `npx wrangler secret put` yourself: give the human the exact command and they type the value in their own terminal, or use the Cloudflare dashboard. Never print, `echo`, `cat`, log or commit a secret; never read `.dev.vars` or `.env*`.
2. **Git: stage by name only.** Never `git add -A`, `git add .` or `git commit -a`. Check `git status` and `git diff --staged`. Never commit `.dev.vars`, real IDs, Worker URLs or tokens. Ask before every commit and push.
3. **Stay inside the repo.** Never read, write or search the human's real notes, local vault or other files outside this folder, including during tests.
4. **Test through the vault MCP tools only**, never by reading local files.
5. **Read-only until the human says otherwise.** Don't enable `ENABLE_WRITES`, `WRITE_CLIENTS`, `ENABLE_MCP_ADMIN`, `BOOTSTRAP_ADMIN_CLIENTS` or `ENABLE_DCR` unless the human asks for it.
6. **Don't retry a refused write.** Report the exact error to the human.
7. **The human approves every sign-in or consent page.** Never click Approve, Allow or Authorize for them.
8. **Cloudflare Workers Free plan only.** Never suggest a paid plan or paid feature.
9. **Ask before** `npx wrangler deploy`, `npx wrangler delete`, or deleting anything.
