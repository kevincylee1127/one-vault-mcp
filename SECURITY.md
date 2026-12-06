# Security policy

## Supported versions

Only the latest release receives security fixes.

| Version | Supported |
|---|---|
| Latest `0.x` | Yes |
| Older | No |

## Reporting a vulnerability

**Don't open a public issue.** Use GitHub's private reporting: this repo's **Security** tab → **Report a vulnerability**.

Please include what you found, steps to reproduce, and the impact. We aim to reply within 7 days and to publish a fix and advisory once it's ready, crediting you unless you'd rather not.

In scope: anything in this repository, for example a way to:

- read files outside the allowed folders, or `private/`;
- write anywhere except new files in `inbox/` and existing files in `notes/`, overwrite an `inbox/` file, or edit without the current `sha`;
- use write tools from an app that wasn't granted writes;
- bypass sign-in, the app domain allowlist or the consent page;
- make the server write a commit message or trailers chosen by the AI, or fake another app's `Written-by` / `Client-Id`;
- make the server leak a token or note content;
- get into `/admin` without an allowlisted GitHub account, or revoke a connection without the page's CSRF token.

## Not a vulnerability in this project

- **A key or password committed to your own vault.** Revoke it now, then follow [If a key was committed](docs/vault-guide.md#if-a-key-was-committed). To prevent it, use the vault template's secret scanning ([Protect your secrets](docs/vault-guide.md#protect-your-secrets)).
- A credential the server's write check didn't recognize. The check covers a short list of common formats by design; report it as a feature request if you'd like a format added.
- What an AI company does with content its AI read through this server, or what an AI chose to write when it had write access.
- Problems in Cloudflare, GitHub or an AI app. Report those to them.

## How this repository protects itself

- GitHub secret scanning and push protection are turned on as soon as this repository is public (they are free only for public repositories).
- Contributors run the same gitleaks pre-commit hook as the vault template, and CI runs gitleaks on every push and pull request.
- All GitHub Actions are pinned to commit SHAs with minimal permissions; pull requests from forks get no secrets.
- Dependabot alerts are on.
