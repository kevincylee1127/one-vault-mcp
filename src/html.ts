/** HTML helpers for the consent page, error pages and /admin. */

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE = `
body{font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
h1{font-size:1.4rem}.warn{background:#fff4e5;border:1px solid #f0b866;padding:.75rem 1rem;border-radius:6px}
.danger{background:#fdecea;border:1px solid #e57373;padding:.75rem 1rem;border-radius:6px}
code{background:#f3f3f3;padding:0 .25rem;border-radius:3px}table{border-collapse:collapse;width:100%}
td,th{border-bottom:1px solid #ddd;padding:.4rem;text-align:left;vertical-align:top;font-size:.95rem}
button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}.muted{color:#666;font-size:.9rem}
`;

/**
 * Security headers for every HTML page this Worker serves: no caching, no
 * framing, no inline script, forms only to the listed targets.
 */
/**
 * `isolateOpener: false` is for pages inside an app's sign-in flow (consent, Connected).
 * Apps such as the Gemini app open the sign-in in a popup and wait for it through
 * `window.opener`; `Cross-Origin-Opener-Policy: same-origin` on any page in that popup
 * cuts the link for good, and the app never finishes. Framing stays blocked either way.
 *
 * `formActions: null` leaves out `form-action`. Chrome checks `form-action` against every
 * redirect that follows a form submit, not just the first. After Allow the chain is
 * this Worker -> GitHub -> this Worker -> the app's redirect_uri -> wherever the app
 * sends the browser next (Google's account-linking page hops to other Google hosts).
 * No fixed list can name those later hops, so a consent page with `form-action` set
 * silently stops the sign-in after Allow (seen with the Gemini app, 2026-12-11).
 * The consent page still has `default-src 'none'` (no script at all), no framing,
 * `base-uri 'none'`, and only escaped values, so there is no injected form to steer.
 */
export function securityHeaders(formActions: string[] | null = ["'self'"], opts: { isolateOpener?: boolean } = {}): Headers {
  const h = new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("Pragma", "no-cache");
  h.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; ${formActions === null ? "" : `form-action ${formActions.join(" ")}; `}frame-ancestors 'none'; base-uri 'none'`,
  );
  h.set("X-Frame-Options", "DENY");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  if (opts.isolateOpener !== false) h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  return h;
}

/** Merge our headers into headers the OAuth library returned (keeps its Set-Cookie and CSP). */
export function mergeHeaders(base: Headers, extra: Headers): Headers {
  const out = new Headers(base);
  for (const [k, v] of extra) {
    if (k.toLowerCase() === "content-security-policy" && out.has(k)) {
      // Two CSP headers are both enforced by browsers (the stricter wins).
      out.append(k, v);
    } else {
      out.set(k, v);
    }
  }
  return out;
}

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export function htmlResponse(title: string, body: string, status = 200, headers?: Headers): Response {
  return new Response(page(title, body), { status, headers: headers ?? securityHeaders() });
}

/** Shown instead of a bare 500 while required settings are missing. Names only, never values. */
export function setupIncompletePage(missing: { name: string; problem: string }[]): Response {
  const items = missing.map((m) => `<li><code>${escapeHtml(m.name)}</code>: ${escapeHtml(m.problem)}</li>`).join("");
  return htmlResponse(
    "Setup incomplete",
    `<h1>Setup incomplete</h1><p>This server is missing required settings:</p><ul>${items}</ul>
<p>Add them in the Cloudflare dashboard (Workers &amp; Pages → your Worker → Settings → Variables and Secrets) or with <code>npx wrangler secret put NAME</code>, then reload this page. New values apply on the next request; no redeploy is needed for secrets.</p>
<p class="muted">See docs/configuration.md for every setting.</p>`,
    503,
  );
}

export function errorPage(title: string, message: string, status = 400): Response {
  return htmlResponse(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`, status);
}
