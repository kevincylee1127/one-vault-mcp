// TEST-ONLY: simulate Cursor's documented DCR registration (forum.cursor.com, 2026-09) against ENABLE_DCR=true.
import { createHash, randomBytes } from "node:crypto";
import { Browser, SERVER } from "./lib.mjs";
const reg = await fetch(`${SERVER}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
  client_name: "Cursor", redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
const rj = await reg.json();
console.log("POST /oauth/register (Cursor-like, 3 redirect URIs incl. cursor://) ->", reg.status, reg.ok ? `client_id=${rj.client_id?.slice(0, 8)}… redirect_uris=${JSON.stringify(rj.redirect_uris)}` : JSON.stringify(rj));
if (reg.ok) {
  for (const redirect of ["http://localhost:8787/callback", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
    const v = randomBytes(32).toString("base64url");
    const u = new URL(`${SERVER}/authorize`);
    u.search = new URLSearchParams({ response_type: "code", client_id: rj.client_id, redirect_uri: redirect, code_challenge: createHash("sha256").update(v).digest("base64url"), code_challenge_method: "S256", scope: "vault:read", resource: `${SERVER}/mcp`, state: "s" }).toString();
    const r = await new Browser().go(u.toString());
    const h = await r.text();
    console.log(`GET /authorize redirect=${redirect} ->`, r.status, /unverified|registered itself/i.test(h) ? "(consent says: name NOT verified)" : h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160));
  }
}
