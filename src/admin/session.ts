import { base64url, randomToken } from "../auth/github-login";

/**
 * Stateless admin session: an HMAC-signed cookie. Nothing is written to KV
 * (the 1,000 writes/day budget is reserved for OAuth, design §5.2).
 *
 * The HMAC key is derived with HKDF from GITHUB_CLIENT_SECRET, so no extra
 * secret is needed; rotating the OAuth App secret signs every admin out.
 */

export const SESSION_COOKIE = "__Host-ovm-admin";
export const STATE_COOKIE = "__Host-ovm-admin-state";
export const SESSION_TTL_SECONDS = 60 * 60; // 1 hour
export const STATE_TTL_SECONDS = 10 * 60;

export interface AdminSession {
  userId: string;
  exp: number; // unix seconds
  nonce: string;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("GITHUB_CLIENT_SECRET is not set");
  const ikm = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("one-vault-mcp"),
      info: new TextEncoder().encode("admin-session-v1"),
    },
    ikm,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sign(secret: string, data: string): Promise<string> {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return base64url(new Uint8Array(sig));
}

async function verify(secret: string, data: string, sig: string): Promise<boolean> {
  const key = await hmacKey(secret);
  try {
    return await crypto.subtle.verify("HMAC", key, b64urlDecode(sig), new TextEncoder().encode(data));
  } catch {
    return false;
  }
}

export async function createSession(secret: string, userId: string, now = Date.now()): Promise<string> {
  const session: AdminSession = { userId, exp: Math.floor(now / 1000) + SESSION_TTL_SECONDS, nonce: randomToken(16) };
  const payload = base64url(new TextEncoder().encode(JSON.stringify(session)));
  return `${payload}.${await sign(secret, `session.${payload}`)}`;
}

export async function readSession(secret: string, cookieValue: string | null, now = Date.now()): Promise<AdminSession | null> {
  if (!cookieValue) return null;
  const [payload, sig, extra] = cookieValue.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  if (!(await verify(secret, `session.${payload}`, sig))) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as AdminSession;
    if (typeof s.userId !== "string" || typeof s.exp !== "number" || typeof s.nonce !== "string") return null;
    if (s.exp <= Math.floor(now / 1000)) return null;
    return s;
  } catch {
    return null;
  }
}

/** CSRF token bound to this session's nonce (synchroniser token). */
export function csrfToken(secret: string, session: AdminSession): Promise<string> {
  return sign(secret, `csrf.${session.nonce}`);
}

export async function checkCsrf(secret: string, session: AdminSession, token: string | null): Promise<boolean> {
  if (!token) return false;
  return verify(secret, `csrf.${session.nonce}`, token);
}

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export function setCookie(name: string, value: string, maxAge: number, sameSite: "Strict" | "Lax" = "Lax"): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}
