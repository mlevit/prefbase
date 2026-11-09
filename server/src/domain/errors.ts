/** Every machine-readable error code the domain raises. The upstream design notes lists each with its status. */
export type ErrorCode =
  // Definitions
  | "invalid_key"
  | "invalid_definition"
  | "invalid_pattern"
  | "invalid_default"
  | "function_not_available"
  | "already_exists"
  | "not_draft"
  | "project_not_found"
  | "segment_not_found"
  | "preference_not_found"
  // Values
  | "invalid_type"
  | "out_of_range"
  | "not_in_enum"
  | "pattern_mismatch"
  | "too_long"
  | "too_many_items"
  | "unknown_field"
  | "missing_field"
  | "too_large"
  // Reads and writes of a segment
  | "invalid_request"
  | "user_required"
  | "user_not_allowed"
  | "invalid_user_id"
  | "user_not_found"
  | "unknown_preference"
  | "preference_draft"
  | "preference_retired"
  | "revision_mismatch"
  // HTTP and admin auth
  | "not_found"
  | "unauthorized"
  | "login_failed"
  | "project_token_not_allowed"
  | "admin_token_not_allowed"
  | "not_an_admin"
  | "cross_origin"
  | "rate_limited"
  | "weak_password"
  | "invalid_username"
  | "token_not_found"
  | "payload_too_large"
  | "unsupported_media_type"
  // /api/v1 auth
  | "forbidden_project"
  | "token_read_only"
  // Lifecycle: state moves, revisions, aliases and retention
  | "invalid_transition"
  | "restore_window_over"
  | "revision_pending"
  | "no_pending_revision"
  | "needs_migration"
  | "key_in_use"
  | "alias_live"
  | "alias_not_found"
  | "purge_needs_preview"
  // A draft's discard while rows point at it
  | "preference_in_use"
  // Migrations of stored values: converters, runs, undo and replace
  | "invalid_converter"
  | "convert_failed"
  | "migration_in_progress"
  | "migration_not_found"
  | "migration_not_undoable"
  | "undo_expired"
  // Segments and projects
  | "segment_in_use"
  | "segment_retired"
  | "project_in_use"
  | "project_retired"
  | "confirm_mismatch"
  // Definition plan and apply
  | "stale_definition"
  | "plan_changed"
  // Options and default functions
  | "function_needs_session"
  | "function_not_found"
  | "not_offered";

export interface PrefbaseErrorInit {
  code: ErrorCode;
  /** The HTTP status the API answers with. */
  status: number;
  /** What went wrong. It may name a key or a rule. It never repeats a stored value or a token. */
  message: string;
  /** One line that says what to do. */
  hint: string;
  /** The preference key the error is about. */
  key?: string;
  /** What the value or definition had to be, for example "int from 1 to 10". */
  expected?: string;
}

/** An error a caller can act on. The API turns it into a 4xx body: `{ error, code, key?, expected?, hint }`. */
export class PrefbaseError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly hint: string;
  readonly key?: string;
  readonly expected?: string;

  constructor(init: PrefbaseErrorInit) {
    super(init.message);
    this.name = "PrefbaseError";
    this.code = init.code;
    this.status = init.status;
    this.hint = init.hint;
    if (init.key !== undefined) this.key = init.key;
    if (init.expected !== undefined) this.expected = init.expected;
  }
}
