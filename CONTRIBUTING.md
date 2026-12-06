# Contributing

Thanks for helping. Bug reports, client test results and pull requests are welcome.

## Before you start

- Security issues: see [SECURITY.md](SECURITY.md), not public issues.
- Bigger changes: open an issue first so we can agree on the approach.

## Development setup

```bash
git clone https://github.com/<owner>/<project-name>.git
cd <project-name>
npm install
cp .dev.vars.example .dev.vars    # TEST vault and TEST OAuth App only, never production secrets
pre-commit install                # required: secret scanning before each commit
npm run typecheck                 # tsc --noEmit
npm test                          # vitest, runs inside workerd (@cloudflare/vitest-plugin)
npm run check                     # typecheck + tests + wrangler deploy --dry-run
npx wrangler dev
```

**Required:** install the gitleaks pre-commit hook (`brew install pre-commit gitleaks`, then `pre-commit install`). CI runs gitleaks too, but a key that reaches a public pull request is already public, so it has to be caught on your computer.

Never commit `.dev.vars`, real tokens, your vault's name, your Worker URL, or real notes. Tests use fake data from the vault template only.

`.npmrc` sets `legacy-peer-deps=true`: the `agents` package declares many optional peer dependencies and npm 10 otherwise fails to resolve the tree. Only `agents/mcp/server` is imported.

## Pull requests

- One change per pull request, with tests.
- CI must pass: type check (`tsc`), tests, and gitleaks.
- New GitHub Actions must be pinned to a full commit SHA and declare minimal `permissions:`.
- Any change to path rules, sign-in, write permissions or tools needs tests for the refusal cases (see the existing path-policy and write-permission tests).
- Never let a tool argument influence the commit message, trailers or author. Provenance is written by the server only.
- Update `CHANGELOG.md` under **Unreleased**.

## Adding a client to the docs

Tested an AI app that isn't listed in [docs/setup.md](docs/setup.md#5-connect-your-ai-clients)? Add a section with the exact steps, your plan with that app, and the date you tested.

## Code of conduct

Be kind and assume good faith.
