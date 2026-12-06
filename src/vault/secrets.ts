/**
 * Server-side write check (design §16.8). Best effort, not gitleaks.
 * All patterns are linear-time (no nested quantifiers) so they cannot be
 * used to burn CPU with crafted input.
 *
 * On a hit, only the rule id is reported, never the matched text.
 */
export interface SecretRule {
  id: string;
  description: string;
  pattern: RegExp;
}

export const SECRET_RULES: readonly SecretRule[] = [
  { id: "github-pat-classic", description: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/ },
  { id: "github-pat-fine-grained", description: "GitHub fine-grained token", pattern: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/ },
  { id: "aws-access-key-id", description: "AWS access key ID", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { id: "anthropic-api-key", description: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-api-key", description: "OpenAI API key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/ },
  { id: "slack-token", description: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { id: "google-api-key", description: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  { id: "private-key", description: "Private key block", pattern: /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/ },
  // Cloudflare API tokens have no fixed prefix; a generic 40-char rule had too
  // many false positives on ordinary notes, so it is deliberately not included.
];

export function findSecret(content: string): SecretRule | null {
  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(content)) return rule;
  }
  return null;
}
