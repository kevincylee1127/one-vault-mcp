// TEST-ONLY: do the hosted clients' real CIMD documents (served verbatim by the fake) pass the
// library's validation and reach our consent page? Token exchange is not tested (needs their keys).
import { createHash, randomBytes } from "node:crypto";
import { Browser, SERVER } from "./lib.mjs";
const cases = [
  ["Claude apps (web/Desktop/mobile)", "https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback"],
  ["ChatGPT (stable CIMD)", "https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect"],
  ["Claude Code", "https://claude.ai/oauth/claude-code-client-metadata", "http://localhost:61234/callback"],
];
for (const [label, cid, redirect] of cases) {
  const v = randomBytes(32).toString("base64url");
  const u = new URL(`${SERVER}/authorize`);
  u.search = new URLSearchParams({ response_type: "code", client_id: cid, redirect_uri: redirect, code_challenge: createHash("sha256").update(v).digest("base64url"), code_challenge_method: "S256", scope: "vault:read", resource: `${SERVER}/mcp`, state: "s" }).toString();
  const r = await new Browser().go(u.toString());
  const html = await r.text();
  const name = html.match(/<h1>Allow (.*?) to read/)?.[1];
  console.log(`${label}: GET /authorize -> ${r.status}; consent title app name = ${name ?? "-"}; verified domain shown = ${/\(verified domain\)/.test(html)}; redirect host = ${html.match(/Access will be sent to <strong>([^<]+)/)?.[1] ?? "-"}${r.status !== 200 ? " body=" + html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200) : ""}`);
}
