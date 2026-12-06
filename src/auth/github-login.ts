/**
 * GitHub sign-in, used only to learn the numeric user ID of whoever is at
 * the browser (design T3, audit B3). No scopes are requested, the GitHub
 * token is used once for GET /user and then dropped; it is never stored.
 */

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function githubAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
}): Promise<string> {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("allow_signup", "false");
  // PKCE (S256) is documented for OAuth Apps (docs.github.com, read 2026-12-06).
  url.searchParams.set("code_challenge", await s256(opts.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  // No `scope` parameter: an empty scope only reveals public profile data.
  return url.toString();
}

export class GitHubLoginError extends Error {}

/** Exchange the code and return the numeric GitHub user ID as a string. */
export async function githubUserIdFromCode(
  opts: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const tokenRes = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "one-vault-mcp" },
    body: new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      code: opts.code,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    }),
  });
  if (!tokenRes.ok) throw new GitHubLoginError(`GitHub token exchange failed (${tokenRes.status}).`);
  const token = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!token.access_token) throw new GitHubLoginError("GitHub did not return an access token.");
  const userRes = await fetcher("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "one-vault-mcp",
    },
  });
  if (!userRes.ok) throw new GitHubLoginError(`GitHub user lookup failed (${userRes.status}).`);
  const user = (await userRes.json()) as { id?: number };
  if (typeof user.id !== "number" || !Number.isSafeInteger(user.id)) throw new GitHubLoginError("GitHub returned no user ID.");
  return String(user.id);
}
