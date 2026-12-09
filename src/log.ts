/**
 * Metadata-only logging (design T10). Never pass note content, tokens,
 * OAuth codes, or matched secret text to this function.
 */
export interface LogEvent {
  event: string;
  user?: string;
  client?: string;
  tool?: string;
  path?: string;
  oldSha?: string;
  newSha?: string;
  commit?: string;
  result: string;
  rule?: string;
  status?: number;
}

export type Logger = (e: LogEvent) => void;

/**
 * One-time OAuth values that must never reach a log line, even by accident
 * (live test 2026-12-09: the /callback URL with GitHub's `code` showed up in
 * Cloudflare's request logs). Matches `name=value` in query strings and forms.
 */
const SENSITIVE_PARAM_RE = /([?&#]|\b)(code|state|code_verifier|access_token|refresh_token|id_token|client_secret|token)=([^&#\s"']*)/gi;

/** Replace the values of OAuth query parameters in any string with REDACTED. */
export function redactSecrets(text: string): string {
  return text.replace(SENSITIVE_PARAM_RE, (_m, pre: string, name: string, value: string) => (value ? `${pre}${name}=REDACTED` : `${pre}${name}=`));
}

/** A URL with its query string and fragment removed, for logging. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}${u.search ? "?REDACTED" : ""}`;
  } catch {
    return redactSecrets(url);
  }
}

/** Every string field goes through redactSecrets before it is written. */
export function formatLogLine(e: LogEvent, now = new Date()): string {
  const clean: Record<string, unknown> = { t: now.toISOString() };
  for (const [k, v] of Object.entries(e)) clean[k] = typeof v === "string" ? redactSecrets(v) : v;
  return JSON.stringify(clean);
}

export const consoleLogger: Logger = (e) => {
  console.log(formatLogLine(e));
};

export const silentLogger: Logger = () => {};
