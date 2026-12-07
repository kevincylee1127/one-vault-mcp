# Local end-to-end harness (TEST-ONLY)

Runs the **real Worker** in `wrangler dev` (local workerd, local KV) against a fake GitHub, and drives it
with the **official MCP TypeScript SDK v2 client** (Streamable HTTP + OAuth with a Client ID Metadata
Document). Nothing here is used in production and nothing here talks to real GitHub or Cloudflare.

How upstreams are faked without touching `src/`: `worker-e2e.ts` is a separate Worker entry that imports
`src/index.ts` unchanged and rewrites outbound `fetch()` for `github.com`, `api.github.com` and the fake
CIMD hosts (`client.test`, `evil.test`, `claude.ai`, `chatgpt.com`) to `fake-github.mjs` on 127.0.0.1. It
refuses to run unless `E2E_FAKE_UPSTREAM` is an `http://127.0.0.1:<port>` URL **and** the request arrived on
localhost. Production `wrangler.jsonc` still points at `src/index.ts`; this entry is only referenced by
`wrangler.e2e.jsonc`.

```bash
cd test/e2e && npm install && cp .dev.vars.example .dev.vars
node fake-github.mjs &                               # 127.0.0.1:9787
(cd ../.. && npx wrangler dev -c test/e2e/wrangler.e2e.jsonc) &   # 127.0.0.1:8788
node run.mjs results.json        # 70 checks: discovery, CIMD, consent, login, tools, writes, admin, refresh, revoke
node hosted-clients.mjs          # real Claude / ChatGPT / Claude Code CIMD documents reach the consent page
node cpu.mjs cpu.json            # V8 profiler over the inspector (noisy local approximation)
(cd bench && npx wrangler deploy --dry-run --outdir /tmp/dist -c ../../../wrangler.jsonc; \
  node --import ./stub-register.mjs bench-node.mjs /tmp/dist/index.js bench.json)   # CPU per request in Node
```

Notes
- In a sandbox with `HTTP(S)_PROXY` set, `wrangler dev` failed to start ("Workers runtime failed to
  start"); unset the proxy variables for wrangler.
- Delete `test/e2e/.wrangler/` between runs for a clean KV (some checks count KV writes).
- `claude-code-login.mjs` plays the human's browser for a real `claude mcp login <name>` run: set
  `BROWSER` to a script that writes the URL to `/tmp/authurl.txt`, then run it.
