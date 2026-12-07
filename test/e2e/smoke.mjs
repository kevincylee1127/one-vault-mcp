import { connect, call } from "./lib.mjs";
const a = await connect("https://client.test/oauth/admin.json", "admin");
console.log(a.human && { consent: a.human.consentStatus, approve: a.human.approveStatus, cb: a.human.callbackStatus, code: a.human.pairingCode, conn: a.human.connectionId, body: a.human.approveBody?.slice(0,300) });
if (a.client) { const t = await a.client.listTools(); console.log(t.tools.map(x=>x.name)); console.log(await call(a.client,"list_skills")); }
