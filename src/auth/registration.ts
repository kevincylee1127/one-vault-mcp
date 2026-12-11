/**
 * Google-only dynamic client registration (ENABLE_DCR=google).
 *
 * The Gemini app checks that the server's OAuth metadata lists a
 * registration_endpoint, even when it identifies itself with a Client ID
 * Metadata Document (Google "OAuth 2.1 implementation guide", common errors,
 * updated 2026-09-14). Fully open DCR lets anyone register any redirect URI.
 * This mode advertises the endpoint but accepts a registration only when every
 * redirect URI is one of Google's account-linking redirect URIs, so an
 * authorization code can only ever be sent back to Google. The owner still has
 * to sign in with GitHub and approve the consent page for each connection.
 */

/** Google's account-linking redirect URIs (same guide, "Allowlist the following URLs"). */
const GOOGLE_REDIRECT_RE = /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9._~-]{1,200}$/;

export function isGoogleRedirectUri(uri: unknown): boolean {
  return typeof uri === "string" && GOOGLE_REDIRECT_RE.test(uri);
}

/** Max request body we read for a registration (bytes). */
export const MAX_REGISTRATION_BYTES = 8 * 1024;

export type RegistrationCheck = { ok: true } | { ok: false; error: string; description: string };

/** Checks a registration request body before the OAuth library stores anything. */
export function checkGoogleRegistration(bodyText: string): RegistrationCheck {
  if (bodyText.length > MAX_REGISTRATION_BYTES) return { ok: false, error: "invalid_client_metadata", description: "Request too large." };
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { ok: false, error: "invalid_client_metadata", description: "Body must be JSON." };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_client_metadata", description: "Body must be a JSON object." };
  const uris = (body as { redirect_uris?: unknown }).redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 6) {
    return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris must list 1 to 6 URIs." };
  }
  if (!uris.every(isGoogleRedirectUri)) {
    return { ok: false, error: "invalid_redirect_uri", description: "This server only accepts registrations from Google's account linking (Gemini app)." };
  }
  return { ok: true };
}
