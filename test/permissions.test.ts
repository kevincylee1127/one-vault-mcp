import { env as baseEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, csrfToken, readSession } from "../src/admin/session";
import type { Env } from "../src/config";
import { getConnection, putConnection } from "../src/perm/store";
import {
  ADMIN_CLIENT,
  ADMIN_ENV,
  BASE,
  call,
  fakeGitHub,
  makeEnv,
  mcp,
  newCounter,
  OTHER_CLIENT,
  runFlow,
  stubNetwork,
  type FakeGitHub,
} from "./flow";

/**
 * v28 permission model (design 附錄 C): admin role, per-connection write
 * approval with a one-time pairing code, guards against self-escalation,
 * lockout and prompt injection, audit log in the vault.
 */

const SECRET = "test-client-secret-for-hmac-derivation";
const kv = () => (baseEnv as unknown as Env).OAUTH_KV;
let gh: FakeGitHub;

beforeEach(async () => {
  gh = fakeGitHub();
  stubNetwork(gh);
  // Start every test with an empty OAUTH_KV so admin counts are exact.
  const keys = await kv().list();
  await Promise.all(keys.keys.map((k) => kv().delete(k.name)));
});
afterEach(() => vi.unstubAllGlobals());

const ADMIN_TOOLS = ["approve_write", "grant_admin", "list_grants", "revoke_admin", "revoke_grant"];

async function names(token: string, o: Partial<Env> = ADMIN_ENV) {
  const r = await mcp(token, "tools/list", {}, o);
  return ((r.body.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name).sort();
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}, o: Partial<Env> = ADMIN_ENV) {
  const r = await mcp(token, "tools/call", { name, arguments: args }, o);
  const text = r.body.result?.content?.[0]?.text;
  const parsed = text ? JSON.parse(text) : null;
  return { isError: r.body.result?.isError === true, data: parsed, raw: r.body, status: r.status };
}

async function connectAdmin() {
  return runFlow({ allowWrite: false, clientId: ADMIN_CLIENT, envOverrides: ADMIN_ENV });
}
async function connectApp(clientId?: string, o: Partial<Env> = ADMIN_ENV) {
  return runFlow({ allowWrite: false, envOverrides: o, ...(clientId ? { clientId } : {}) });
}

async function adminPost(path: string, body: Record<string, string>, o: Partial<Env> = ADMIN_ENV) {
  const cookieValue = await createSession(SECRET, "1001");
  const session = (await readSession(SECRET, cookieValue))!;
  return call(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { Cookie: `__Host-ovm-admin=${cookieValue}`, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...body, csrf: await csrfToken(SECRET, session) }),
    }),
    makeEnv(newCounter(), o),
  );
}
async function adminPage(o: Partial<Env> = ADMIN_ENV) {
  const res = await call(new Request(`${BASE}/admin`, { headers: { Cookie: `__Host-ovm-admin=${await createSession(SECRET, "1001")}` } }), makeEnv(newCounter(), o));
  return res.text();
}

async function allKvValues(): Promise<string> {
  const keys = await kv().list();
  const values = await Promise.all(keys.keys.map((k) => kv().get(k.name)));
  return values.join("\n");
}

describe("new connection: read-only + pending write request + one-time code", () => {
  it("full pairing flow: sign-in page shows the code, admin approves with it, app can write", async () => {
    const admin = await connectAdmin();
    expect(await names(admin.accessToken!)).toEqual(expect.arrayContaining(ADMIN_TOOLS));

    const app = await connectApp();
    expect(app.callbackStatus).toBe(200);
    expect(app.connectedHtml).toContain("Only do this if you started this connection yourself");
    expect(app.pairingCode).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    // Read-only, no admin tools, no write tools.
    expect(await names(app.accessToken!)).toEqual(["get_skill", "list_notes", "list_skills", "read_note", "search_notes"]);
    // The code is never stored in plain text.
    const store = await allKvValues();
    expect(store).not.toContain(app.pairingCode!);
    expect(store).not.toContain(app.pairingCode!.replace("-", ""));

    const listed = await tool(admin.accessToken!, "list_grants");
    const text = JSON.stringify(listed.data);
    expect(text).not.toContain(app.pairingCode!.replace("-", ""));
    expect(text).not.toContain("codeHash");
    const row = listed.data.connections.find((c: any) => c.connection_id === app.connectionId);
    expect(row).toMatchObject({ can_write: false, is_admin: false, pending_write_request: { attempts_left: 5 } });
    expect(listed.data.connections.find((c: any) => c.is_you).connection_id).toBe(admin.connectionId);

    const wrong = await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: "2222-2222" });
    expect(wrong.isError).toBe(true);
    expect(wrong.data.error).toBe("code_mismatch");
    expect(wrong.data.message).toContain("4 attempt(s) left");

    const counter = newCounter();
    const ok = await mcp(admin.accessToken!, "tools/call", { name: "approve_write", arguments: { connection_id: app.connectionId, code: app.pairingCode!.toLowerCase() } }, ADMIN_ENV, counter);
    expect(ok.body.result.isError).toBeFalsy();
    expect(await names(app.accessToken!)).toContain("inbox_append");

    // Single use.
    const again = await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode });
    expect(again.data.error).toBe("no_pending_request");

    // Audit log: sign-in request, failed code, approval; trailers on the commits.
    const log = [...gh.audit.values()].join("\n");
    expect(log).toMatch(/\| write_requested \| via=sign-in/);
    expect(log).toMatch(/\| approve_write_failed_code \| via=mcp/);
    expect(log).toMatch(/\| approve_write \| via=mcp \| user=1001 \| actor=c_\S+ https:\/\/admin\.example\/oauth\/client\.json/);
    const auditCommits = gh.puts.filter((p) => p.url.includes("/.mcp-audit/"));
    const last = String(auditCommits[auditCommits.length - 1]!.body.message);
    expect(last).toContain("Audit-Action: approve_write");
    expect(last).toContain(`Target-Connection: ${app.connectionId}`);
    expect(last).toContain(`Actor-Client: ${ADMIN_CLIENT}`);
    console.log(`KV_MEASURE approve_write ${JSON.stringify(counter)}`);
    // 1 put for the approval; reads/lists bounded (grant listing + records).
    expect(counter.put).toBe(1);
    expect(counter.delete).toBe(0);
  });

  it("no pending request and no code page when writes are off, MCP admin is off, or the app is outside WRITE_CLIENTS", async () => {
    for (const o of [
      { ...ADMIN_ENV, ENABLE_WRITES: "false" },
      { ...ADMIN_ENV, ENABLE_MCP_ADMIN: "false" },
      { ...ADMIN_ENV, WRITE_CLIENTS: OTHER_CLIENT },
    ]) {
      const app = await connectApp(undefined, o);
      expect(app.callbackStatus).toBe(302);
      expect(app.pairingCode).toBeUndefined();
      expect(await getConnection(kv(), app.connectionId!)).toBeNull();
    }
  });

  it("/admin shows the pending request without the code, and Allow writes works without a code", async () => {
    const app = await connectApp();
    const page = await adminPage();
    expect(page).toContain(app.connectionId!);
    expect(page).toContain("write request pending until");
    expect(page).not.toContain(app.pairingCode!);
    await adminPost("/admin/perm", { action: "allow_write", connection_id: app.connectionId! });
    expect(await names(app.accessToken!)).toContain("inbox_append");
    await adminPost("/admin/perm", { action: "remove_write", connection_id: app.connectionId! });
    expect(await names(app.accessToken!)).not.toContain("inbox_append");
    expect([...gh.audit.values()].join("\n")).toMatch(/\| revoke_write \| via=admin-page/);
  });

  it("approve_write is refused while ENABLE_WRITES=false", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    const r = await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode }, { ...ADMIN_ENV, ENABLE_WRITES: "false" });
    expect(r.data.error).toBe("not_allowed");
    expect((await getConnection(kv(), app.connectionId!))!.write).toBe(false);
  });
});

describe("admin tools are invisible to non-admins", () => {
  it("absent from tools/list, and calling one looks exactly like calling a made-up tool", async () => {
    const app = await connectApp();
    expect(await names(app.accessToken!)).not.toContain("list_grants");
    const real = await mcp(app.accessToken!, "tools/call", { name: "list_grants", arguments: {} }, ADMIN_ENV);
    const fake = await mcp(app.accessToken!, "tools/call", { name: "zz_no_such", arguments: {} }, ADMIN_ENV);
    const norm = (b: unknown) => JSON.stringify(b).replace(/"id":\d+/, "").replace(/list_grants|zz_no_such/g, "X");
    expect(norm(real.body)).toBe(norm(fake.body));
  });

  it("bootstrap client gets no admin tools when ENABLE_MCP_ADMIN is off (open-source default)", async () => {
    const admin = await connectAdmin();
    expect(await names(admin.accessToken!, { ...ADMIN_ENV, ENABLE_MCP_ADMIN: "false" })).not.toContain("list_grants");
    expect(await names(admin.accessToken!, { ...ADMIN_ENV, ENABLE_MCP_ADMIN: "" })).not.toContain("list_grants");
  });

  it("admin is re-checked against ALLOWED_CLIENT_DOMAINS on every call", async () => {
    const admin = await connectAdmin();
    const r = await mcp(admin.accessToken!, "tools/list", {}, { ...ADMIN_ENV, ALLOWED_CLIENT_DOMAINS: "app.example" });
    expect(r.status).toBe(403);
  });
});

describe("no self-escalation", () => {
  it("cannot approve its own connection or another connection of its own app", async () => {
    const admin = await connectAdmin();
    const self = await tool(admin.accessToken!, "approve_write", { connection_id: admin.connectionId, code: admin.pairingCode ?? "2222-2222" });
    expect(self.data.error).toBe("not_allowed");
    const device2 = await connectAdmin();
    const r = await tool(admin.accessToken!, "approve_write", { connection_id: device2.connectionId, code: device2.pairingCode });
    expect(r.data.error).toBe("not_allowed");
    expect(r.data.message).toContain("/admin");
    expect((await getConnection(kv(), device2.connectionId!))!.write).toBe(false);
  });

  it("grant_admin cannot target itself; for another app it only creates a pending promotion that /admin must confirm", async () => {
    const admin = await connectAdmin();
    expect((await tool(admin.accessToken!, "grant_admin", { connection_id: admin.connectionId })).data.error).toBe("not_allowed");
    const app = await connectApp();
    const req = await tool(admin.accessToken!, "grant_admin", { connection_id: app.connectionId });
    expect(req.data.status).toBe("pending_confirmation");
    expect(await names(app.accessToken!)).not.toContain("list_grants");
    const page = await adminPage();
    expect(page).toContain("Admin promotions waiting for you");
    const res = await adminPost("/admin/perm", { action: "confirm_admin", connection_id: app.connectionId! });
    expect(res.status).toBe(303);
    expect(await names(app.accessToken!)).toContain("list_grants");
    // The new admin still cannot approve its own write access.
    expect((await tool(app.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode })).data.error).toBe("not_allowed");
  });

  it("arbitrary IDs are rejected by the schema; unknown well-formed IDs get one generic answer", async () => {
    const admin = await connectAdmin();
    const bad = await mcp(admin.accessToken!, "tools/call", { name: "approve_write", arguments: { connection_id: "grant:1001:x", code: "x" } }, ADMIN_ENV);
    expect(JSON.stringify(bad.body)).toMatch(/isError|invalid|-32602/i);
    const none = await tool(admin.accessToken!, "approve_write", { connection_id: "c_AAAAAAAAAAAAAAAA", code: "2222-2222" });
    expect(none.data.error).toBe("no_pending_request");
  });
});

describe("lockout prevention", () => {
  it("the last admin cannot be revoked or demoted through MCP, only on /admin", async () => {
    const admin = await connectAdmin();
    expect((await tool(admin.accessToken!, "revoke_grant", { connection_id: admin.connectionId })).data.error).toBe("last_admin");
    expect((await tool(admin.accessToken!, "revoke_admin", { connection_id: admin.connectionId })).data.error).toBe("last_admin");
    // With a second admin, revoking one is allowed.
    const second = await connectAdmin();
    const r = await tool(admin.accessToken!, "revoke_admin", { connection_id: second.connectionId });
    expect(r.data.revoked_admin).toBe(true);
    expect(await names(second.accessToken!)).not.toContain("list_grants");
    expect((await getConnection(kv(), second.connectionId!))!.adminRevoked).toBe(true);
    // /admin can remove the last admin.
    const res = await adminPost("/admin/perm", { action: "revoke_admin", connection_id: admin.connectionId! });
    expect(res.status).toBe(303);
    expect(await names(admin.accessToken!)).not.toContain("list_grants");
  });
});

describe("pairing code abuse and edge cases", () => {
  it("five wrong codes void the request; the right code afterwards does not work", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    for (let i = 0; i < 5; i++) await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: "2222-2222" });
    const r = await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode });
    expect(r.data.error).toBe("no_pending_request");
    expect((await getConnection(kv(), app.connectionId!))!.write).toBe(false);
  });

  it("an expired request cannot be approved", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    const rec = (await getConnection(kv(), app.connectionId!))!;
    rec.pendingWrite!.expiresAt = Date.now() - 1000;
    await putConnection(kv(), rec);
    expect((await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode })).data.error).toBe("no_pending_request");
  });

  it("revoking a grant mid-flow removes its pending request and its access", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    const readsApp = newCounter();
    await mcp(app.accessToken!, "tools/list", {}, ADMIN_ENV, readsApp);
    const readsAdmin = newCounter();
    await mcp(admin.accessToken!, "tools/list", {}, ADMIN_ENV, readsAdmin);
    const revokeCount = newCounter();
    const rr = await mcp(admin.accessToken!, "tools/call", { name: "revoke_grant", arguments: { connection_id: app.connectionId } }, ADMIN_ENV, revokeCount);
    console.log(`KV_MEASURE signin_with_pending ${JSON.stringify(app.kvDuring.callback)} mcp_call_app ${JSON.stringify(readsApp)} mcp_call_admin ${JSON.stringify(readsAdmin)} revoke_grant ${JSON.stringify(revokeCount)}`);
    const r = { data: JSON.parse(rr.body.result.content[0].text) };
    expect(r.data.revoked).toBe(true);
    expect((await mcp(app.accessToken!, "tools/list", {}, ADMIN_ENV)).status).toBe(401);
    expect(await getConnection(kv(), app.connectionId!)).toBeNull();
    expect((await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode })).data.error).toBe("no_pending_request");
  });

  it("token refresh keeps the connection and its write approval; re-auth makes a new read-only connection", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode });
    const res = await call(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: app.refreshToken!, client_id: "https://app.example/oauth/client.json" }),
      }),
      makeEnv(newCounter(), ADMIN_ENV),
    );
    const refreshed = (await res.json()) as { access_token: string };
    expect(await names(refreshed.access_token)).toContain("inbox_append");
    const again = await connectApp();
    expect(again.connectionId).not.toBe(app.connectionId);
    expect(await names(again.accessToken!)).not.toContain("inbox_append");
    expect(await names(app.accessToken!)).toContain("inbox_append"); // old device unaffected
  });

  it("a change the audit log cannot record is refused (MCP); /admin still acts and says so", async () => {
    const admin = await connectAdmin();
    const app = await connectApp();
    gh.failAudit = true;
    const r = await tool(admin.accessToken!, "approve_write", { connection_id: app.connectionId, code: app.pairingCode });
    expect(r.data.error).toBe("audit_failed");
    expect((await getConnection(kv(), app.connectionId!))!.write).toBe(false);
    const rv = await tool(admin.accessToken!, "revoke_grant", { connection_id: app.connectionId });
    expect(rv.data.error).toBe("audit_failed");
    expect((await mcp(app.accessToken!, "tools/list", {}, ADMIN_ENV)).status).toBe(200);
    const res = await adminPost("/admin/perm", { action: "allow_write", connection_id: app.connectionId! });
    expect(res.headers.get("Location")).toContain("audit=failed");
    expect((await getConnection(kv(), app.connectionId!))!.write).toBe(true);
  });
});

describe("/admin emergency path", () => {
  it("one switch turns every MCP admin off, then the compromised connection is revoked", async () => {
    const admin = await connectAdmin();
    const off = await adminPost("/admin/mcp-admin", { disabled: "1" });
    expect(off.status).toBe(303);
    expect(await names(admin.accessToken!)).not.toContain("list_grants");
    const page = await adminPage();
    expect(page).toContain("switched off by the emergency switch");
    expect(page).toContain("mcp_admin_disabled");
    // While off, sign-ins create no pending requests (nothing an attacker could get approved later).
    const app = await connectApp();
    expect(app.callbackStatus).toBe(302);
    await adminPost("/admin/mcp-admin", { disabled: "0" });
    expect(await names(admin.accessToken!)).toContain("list_grants");
  });

  it("forged or cross-site POSTs to the new /admin actions are refused", async () => {
    const admin = await connectAdmin();
    const cookieValue = await createSession(SECRET, "1001");
    const res = await call(
      new Request(`${BASE}/admin/mcp-admin`, {
        method: "POST",
        headers: { Cookie: `__Host-ovm-admin=${cookieValue}`, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ disabled: "1", csrf: "x" }),
      }),
      makeEnv(newCounter(), ADMIN_ENV),
    );
    expect(res.status).toBe(403);
    const bad = await adminPost("/admin/perm", { action: "drop_table", connection_id: admin.connectionId! });
    expect(bad.status).toBe(400);
  });
});
