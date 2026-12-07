/** Errors a tool returns to the AI. Messages never include note content, tokens or matched secrets. */
export type ToolErrorCode =
  | "invalid_path"
  | "forbidden_path"
  | "not_found"
  | "not_a_file"
  | "too_large"
  | "conflict"
  | "temporary_conflict"
  | "already_exists"
  | "rate_limited"
  | "secret_detected"
  | "no_write_permission"
  | "index_missing"
  | "index_invalid"
  | "tree_truncated"
  | "invalid_input"
  | "not_configured"
  | "upstream_error"
  | "not_allowed"
  | "no_pending_request"
  | "code_mismatch"
  | "last_admin"
  | "audit_failed";

export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}
