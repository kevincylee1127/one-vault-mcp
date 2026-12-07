// TEST-ONLY: act as the human's browser for a real `claude mcp login` run.
// Reads the authorize URL Claude Code tried to open (BROWSER=/tmp/browser.sh wrote it), approves,
// signs in at fake GitHub, and delivers the code to Claude Code's own loopback listener.
import { readFileSync } from "node:fs";
import { Browser, hidden, unescape, SERVER } from "./lib.mjs";
const url = readFileSync(process.argv[2] ?? "/tmp/authurl.txt", "utf8").trim().split("\n").pop();
const b = new Browser();
let r = await b.go(url);
const consent = await r.text();
console.log("consent", r.status, /Claude Code/.test(consent) ? "shows 'Claude Code'" : "", /claude\.ai<\/strong> \(verified domain\)/.test(consent) ? "domain claude.ai verified" : "");
r = await b.post(`${SERVER}/authorize`, { handle: hidden(consent, "handle"), decision: "approve" });
const gh = new URL(r.headers.get("location")); gh.searchParams.set("e2e_user", "1001");
r = await b.go(gh.toString()); r = await b.go(r.headers.get("location"));
let loc = r.headers.get("location"); let code = null;
if (!loc) { const html = await r.text(); code = html.match(/<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/)?.[1]; loc = unescape(html.match(/<a href="([^"]+)"><strong>Continue/)[1]); console.log("Connected page: pairing code shown =", Boolean(code), "conn", html.match(/Connection ID: <code>(c_[^<]+)/)?.[1]); }
const cb = new URL(loc);
console.log("redirect to Claude Code:", `${cb.origin}${cb.pathname}?code=<redacted>&state=${cb.searchParams.has("state") ? "<present>" : "-"}&iss=${cb.searchParams.get("iss")}`);
r = await fetch(loc, { redirect: "manual" });
console.log("Claude Code loopback answered", r.status, (await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160));
