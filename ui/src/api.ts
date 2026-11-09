import { useEffect, useState } from "react";
import { s } from "./strings.js";

// ---- The shapes of /api/admin answers (GET /openapi.json describes each one). ----

export interface Me {
  method: "session" | "proxy" | "token";
  name: string;
  actor: string;
  /** Only for an admin token: whether it has the functions scope. */
  functions?: boolean;
}

/** Whether the caller may stage, test and publish function code: a person who signed in, or a token with the functions scope. */
export function mayPublishFunctions(me: Me): boolean {
  return me.method !== "token" || me.functions === true;
}

export interface ProjectInfo {
  id: string;
  key: string;
  name: string;
  description: string | null;
  state: "active" | "retired";
  definitionVersion: number;
  createdAt: number;
  updatedAt: number;
}

export type Scope = "user" | "project";
export type PreferenceState = "draft" | "public" | "deprecated" | "retired";
export type ScalarType = "int" | "double" | "string" | "bool";
export type PreferenceType = ScalarType | "list" | "map";

export type ElementDescriptor = { type: ScalarType } | { type: "object"; fields: Record<string, { type: ScalarType; required?: boolean }> };

export interface Constraints {
  enum?: (string | number)[];
  min?: number;
  max?: number;
  pattern?: string;
  maxLength?: number;
  maxItems?: number;
}

/** A scalar that an option can be: a value of a scalar type, a list's scalar item, or a map key. */
export type OptionScalar = string | number | boolean;

/**
 * A value an options function offers (the upstream design notes, "What an option is"): a scalar's whole value, a list's item
 * (a scalar or a whole object), or a map's key.
 */
export type OptionValue = OptionScalar | Record<string, unknown>;

/** One offered value, with an optional label for a person. */
export interface OptionItem {
  value: OptionValue;
  label?: string;
}

export type FunctionKind = "options" | "default";

/**
 * Code that computes the allowed values and the default. The server fills in `ttlSeconds` and writes each fallback item
 * as `{ value, label? }`. A bare fallback item is a scalar: an object is always `{ value, label? }`.
 */
export interface PreferenceFunctions {
  options?: { source: string; ttlSeconds?: number; fallback: (OptionScalar | OptionItem)[] };
  default?: { source: string; ttlSeconds?: number };
}

export interface PreferenceDefinition {
  type: PreferenceType;
  element?: ElementDescriptor;
  nullable?: boolean;
  default: unknown;
  constraints?: Constraints;
  description?: string;
  functions?: PreferenceFunctions;
}

/** Where served options or a served default come from: a good result, the last good one after a failed run, or the fallback. */
export type FunctionSource = "function" | "fallback" | "function_error";

/** The options on offer now: what a write may set. */
export interface OfferedOptions {
  items: OptionItem[];
  source: FunctionSource;
  fetchedAt: number | null;
  stale: boolean;
}

export interface Definitions {
  project: { key: string; name: string; description: string | null; definitionVersion: number };
  segments: { key: string; scope: Scope; position: number; description: string | null; state: "active" | "retired" }[];
  preferences: {
    segment: string;
    scope: Scope;
    key: string;
    state: PreferenceState;
    version: number;
    definition: PreferenceDefinition;
    deprecated?: unknown;
    /** Only for a preference with an options function. */
    options?: OfferedOptions;
  }[];
}

/** The status of one function of the current version: what reads serve, and its last run. */
export interface FunctionStatus {
  source: FunctionSource;
  fetchedAt: number | null;
  stale: boolean;
  /** The code of the last failed run, or null. */
  error: string | null;
  sourceHash: string;
  ttlSeconds: number;
  lastRunAt: number | null;
  durationMs: number | null;
  errorCount: number;
  nextRunAt: number | null;
}

/** One `ctx.fetch` of a run: never the query, a header or a body. */
export interface FetchSummary {
  method: string;
  host: string;
  path: string;
  status: number | null;
  ms: number;
  bytes: number;
  error?: string;
  refused?: true;
}

/** A test run: the checked result or the error, the console lines, the times and each fetch. */
export interface FunctionTest {
  kind: FunctionKind;
  ok: boolean;
  /** Options as `{ value, label? }`, or the default value. Absent on a failure. */
  result?: unknown;
  /** `hint` is there where the server knows what to do about the error, such as a null result that the preference refuses. */
  error: { code: string; message: string; hint?: string } | null;
  logs: string[];
  fetches: FetchSummary[];
  durationMs: number;
  cpuMs: number;
  sourceHash: string;
}

/** A refresh: the code of a failed run only, and the status after it. */
export interface FunctionRefresh {
  kind: FunctionKind;
  ok: boolean;
  error: { code: string } | null;
  durationMs: number;
  status: FunctionStatus;
}

export type ChangeClass = "safe" | "widening" | "migrating";

/** One changed field: `type`, `element`, `nullable`, `default`, `constraints.<name>` or `description`. */
export interface FieldChange {
  field: string;
  before?: unknown;
  after?: unknown;
}

export interface Impact {
  key: string;
  class: ChangeClass;
  reasons: string[];
  stored: { users: number; project: number };
  failing: number;
  followingDefault: number;
  samples: { before: string; after: string; fits: boolean }[];
  readers: string[];
}

export interface PendingRevision {
  key: string;
  version: number;
  definition: PreferenceDefinition;
  note: string | null;
  createdBy: string;
  createdAt: number;
  changes: FieldChange[];
  class: ChangeClass;
  reasons: string[];
  impact: Impact;
  /** A migrating change: the converter kinds that fit. Else empty. */
  converters: ConverterKind[];
  /** The converter the revision holds for its migration, or null. */
  converter: Converter | null;
}

/** A draft after an edit in place (`PATCH .../preferences/:key`): its version 1, changed. */
export interface DraftUpdate {
  key: string;
  state: "draft";
  version: number;
  definition: PreferenceDefinition;
  changes: FieldChange[];
}

export const CONVERTER_KINDS = ["parse", "format", "wrap", "first", "map", "clamp", "truncate", "default"] as const;
export type ConverterKind = (typeof CONVERTER_KINDS)[number];
export const ON_FAIL = ["default", "drop", "abort"] as const;
export type OnFail = (typeof ON_FAIL)[number];

/** Turns a stored value of the old definition into one of the new. `table` is for `map` only: old value as text to new value. */
export interface Converter {
  kind: ConverterKind;
  onFail?: OnFail;
  table?: Record<string, unknown>;
}

/** What a converter did to each stored value. `failed` is above 0 only with onFail `abort`, and then the real run refuses. */
export interface ConversionCounts {
  total: number;
  converted: number;
  unchanged: number;
  defaulted: number;
  dropped: number;
  failed: number;
}

/** A stored value before and after, as JSON text. `after` is what a reader gets. No user id. */
export interface ConversionSample {
  before: string;
  after: string;
  outcome: "converted" | "unchanged" | "defaulted" | "dropped" | "failed";
}

/** A migration's dry run, or its result. The real run sends `planHash` back as `confirm`. */
export interface MigrationPlan {
  dryRun: boolean;
  key: string;
  fromVersion: number;
  toVersion: number;
  converter: Converter;
  counts: ConversionCounts;
  samples: ConversionSample[];
  planHash: string;
  runId?: string;
  definitionVersion?: number;
}

/** An undo's dry run, or its result. `kept`: values a write changed after the migration, which stay. */
export interface UndoPlan {
  dryRun: boolean;
  key: string;
  runId: string;
  fromVersion: number;
  toVersion: number;
  restoresVersion: number;
  counts: { restored: number; kept: number };
  expiresAt: number;
  planHash: string;
  definitionVersion?: number;
}

/** A replace's dry run, or its result. `skipped`: owners that have a value of the new preference already. */
export interface ReplacePlan {
  dryRun: boolean;
  from: Address;
  to: Address;
  converter: Converter;
  sunsetAt: number;
  counts: ConversionCounts & { skipped: number };
  samples: ConversionSample[];
  planHash: string;
  runId?: string;
  definitionVersion?: number;
}

/** One migration or replace run of a preference. */
export interface MigrationRun {
  id: string;
  kind: "in_place" | "replace";
  state: "running" | "done" | "failed" | "undone";
  fromVersion: number;
  toVersion: number;
  converter: unknown;
  counts: { converted: number; defaulted: number; dropped: number; failed: number };
  replacedBy: Address | null;
  startedBy: string;
  startedAt: number;
  finishedAt: number | null;
  undoneAt: number | null;
  /** A done in-place run: when its undo copies expire. */
  undoUntil: number | null;
}

export interface Address {
  segment: string;
  key: string;
}

export interface VersionInfo {
  version: number;
  definition: PreferenceDefinition;
  note: string | null;
  createdBy: string;
  createdAt: number;
  publishedBy: string | null;
  publishedAt: number | null;
}

export interface PreferenceDetail {
  segment: string;
  scope: Scope;
  key: string;
  state: PreferenceState;
  version: number;
  definition: PreferenceDefinition;
  deprecated: { since: number | null; sunset: number | null; replacedBy: Address | null } | null;
  retiredAt: number | null;
  pending: PendingRevision | null;
  /** The published versions, the newest first. */
  versions: VersionInfo[];
  aliases: { key: string; endsAt: number | null }[];
  usage: { lastReadAt: number | null; readers: { name: string; lastReadAt: number }[] };
  /** The status of each function of the current version. Null without functions. */
  functions: { options?: FunctionStatus; default?: FunctionStatus } | null;
}

/** The definition patch of a revision. A field replaces the old one whole. `null` removes element, constraints, description or functions. */
export interface RevisionPatch {
  type?: PreferenceType;
  element?: ElementDescriptor | null;
  nullable?: boolean;
  default?: unknown;
  constraints?: Constraints | null;
  description?: string | null;
  functions?: PreferenceFunctions | null;
}

export interface SegmentInfo {
  id: string;
  project: string;
  key: string;
  scope: Scope;
  position: number;
  description: string | null;
  state: "active" | "retired";
  retiredAt: number | null;
}

export interface UsageReport {
  quietDays: number;
  readyToRetire: { segment: string; key: string; deprecatedAt: number | null; lastReadAt: number | null }[];
}

/** Rows of each kind that a project delete removes. */
export interface ProjectCounts {
  segments: number;
  preferences: number;
  versions: number;
  aliases: number;
  users: number;
  values: number;
  revisions: number;
  tokens: number;
  reads: number;
  migrationRuns: number;
  undoCopies: number;
}

/** What a delete of the project would remove and keep. `tokensUsedRecently`: live tokens used within the last 24 hours. */
export interface DeletePreview {
  key: string;
  name: string;
  state: "active" | "retired";
  removes: ProjectCounts;
  keeps: { audit: number };
  tokensUsedRecently: number;
}

export interface PurgePlan {
  dryRun: boolean;
  olderThanDays: number;
  preferences: { segment: string; key: string; values: number }[];
  total: number;
  planHash: string;
}

/** A definition file: what export writes and what plan and apply read. */
export interface DefinitionFile {
  project: string;
  definition_version: number;
  segments: { key: string; scope: Scope; description?: string; preferences: Record<string, unknown>[] }[];
}

export type PlanAction = "create" | "unchanged" | "revise" | "move" | "rename" | "retire" | "refused";

export interface PlanItem {
  target: "project" | "segment" | "preference";
  action: PlanAction;
  segment?: string;
  key?: string;
  scope?: Scope;
  state?: PreferenceState;
  sunset?: number | null;
  replacedBy?: string | null;
  renamedFrom?: string;
  from?: PreferenceState;
  to?: PreferenceState;
  steps?: string[];
  class?: ChangeClass;
  reasons?: string[];
  changes?: FieldChange[];
  impact?: { stored?: { users: number; project: number }; failing?: number };
  converters?: string[];
  /** A revise of a draft: the apply changes it in place, with no class. */
  draft?: boolean;
  note?: string;
  code?: string;
  status?: number;
  error?: string;
  hint?: string;
  expected?: string;
}

export type PlanSummary = Record<PlanAction, number> & { changes: number; applicable: boolean };

export interface PlanOptions {
  prune?: boolean;
  force?: boolean;
  createProject?: boolean;
}

export interface Plan {
  project: string;
  definition_version: number;
  expected_definition_version: number;
  prune: boolean;
  force: boolean;
  createProject: boolean;
  items: PlanItem[];
  summary: PlanSummary;
  blocked: { segment?: string; key?: string; code: string; status: number; error: string; hint: string; expected?: string }[];
  plan_hash: string;
}

export interface Applied {
  project: string;
  plan_hash: string;
  definition_version: number;
  summary: PlanSummary;
}

export interface Token {
  id: string;
  name: string;
  scope: "rw" | "ro";
  prefix: string;
  createdBy: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** Admin tokens only: the functions scope. */
  functions?: boolean;
}

export interface TokenCreated extends Token {
  token: string;
}

/** Where a value comes from: a stored value (`user` or `project`), or the definition's default. */
export type ValueSource = "user" | "project" | "default";

/** A segment's values, in the `/api/v1` shape. `meta` holds only the keys that have something to say. */
export interface SegmentValues {
  values: Record<string, unknown>;
  sources: Record<string, ValueSource>;
  meta: Record<string, { deprecated?: unknown; invalid_override?: true; not_offered?: true; alias_of?: string }>;
  revision: number;
}

/** One user's values of a user-scope segment. An unknown user gets the defaults and `registered: false`. */
export interface UserValues extends SegmentValues {
  registered: boolean;
  firstSeenAt: number | null;
  lastSeenAt: number | null;
}

/** A write of values: `unset` resets a key to its default. `ifRevision` is the revision of the last read (412 when it moved on). */
export interface ValuesWrite {
  set?: Record<string, unknown>;
  unset?: string[];
  ifRevision?: number;
}

export interface UserPage {
  users: { userId: string; firstSeenAt: number; lastSeenAt: number }[];
  next: number | null;
}

export interface AuditEntry {
  id: string;
  /** The key of the row's project, or null: a row with no project, or a row of a deleted project. */
  project: string | null;
  actor: string;
  /** For a `token:<id>` actor whose token still exists: the token's name. */
  actorName?: string;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  before: unknown;
  after: unknown;
  createdAt: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  next: number | null;
}

/** A page of the audit log and its filters. An empty filter is left out. `project` is a key, or "none" for no project. */
export interface AuditQuery {
  offset: number;
  limit: number;
  project?: string;
  action?: string;
  actor?: string;
}

function auditQuery({ offset, limit, ...filters }: AuditQuery): string {
  const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  for (const name of ["project", "action", "actor"] as const) {
    const value = filters[name];
    if (value !== undefined && value !== "") q.set(name, value);
  }
  return q.toString();
}

// ---- Errors ----

/** An error answer: `{ error, code, key?, expected?, hint }`, or a network failure (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly key?: string,
    readonly expected?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Any thrown value as an ApiError, so a screen has one kind of error to show. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  return new ApiError(0, "client", err instanceof Error ? err.message : String(err));
}

/** The server writes short lowercase messages. The UI shows them as sentences. */
export function sentence(text: string | undefined): string {
  if (text === undefined || text === "") return "";
  const t = text.trim();
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

function isErrorBody(v: unknown): v is { error: string; code: string; key?: string; expected?: string; hint?: string } {
  return typeof v === "object" && v !== null && typeof (v as { error?: unknown }).error === "string" && typeof (v as { code?: unknown }).code === "string";
}

// A 401 on any call except the session check sends the app to the sign-in screen.
let unauthorized: () => void = () => undefined;
export function onUnauthorized(handler: () => void): void {
  unauthorized = handler;
}

interface CallOptions {
  signal?: AbortSignal;
  /** Don't report a 401 to the app: the caller handles it (the session check, the sign-in form). */
  quiet401?: boolean;
}

export async function call<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown, options: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    throw new ApiError(0, "network", s.errors.network, s.errors.networkHint);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text === "" ? null : JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && options.quiet401 !== true) unauthorized();
    if (res.status >= 500) throw new ApiError(res.status, "internal", s.errors.server, s.errors.serverHint);
    if (isErrorBody(data)) {
      // A message about one key starts with "<key>: ". The screen shows the error next to that key, so drop it.
      const message = data.key !== undefined && data.error.startsWith(`${data.key}: `) ? data.error.slice(data.key.length + 2) : data.error;
      throw new ApiError(res.status, data.code, sentence(message), sentence(data.hint), data.key, data.expected);
    }
    throw new ApiError(res.status, "unknown", s.errors.unexpected(res.status));
  }
  return data as T;
}

const enc = encodeURIComponent;
const project = (key: string) => `/api/admin/projects/${enc(key)}`;
const preference = (key: string, segment: string, pref: string) => `${project(key)}/segments/${enc(segment)}/preferences/${enc(pref)}`;

/** Every /api/admin call the UI makes. */
export const admin = {
  me: () => call<Me>("GET", "/api/admin/me", undefined, { quiet401: true }),
  setupOpen: async (): Promise<boolean> => {
    try {
      return (await call<{ open: boolean }>("GET", "/api/admin/setup")).open;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return false;
      throw err;
    }
  },
  setup: (username: string, password: string) => call<Me>("POST", "/api/admin/setup", { username, password }),
  login: (username: string, password: string) => call<Me>("POST", "/api/admin/login", { username, password }, { quiet401: true }),
  logout: () => call<undefined>("POST", "/api/admin/logout"),

  projectsPath: "/api/admin/projects",
  projectPath: project,
  createProject: (input: { key: string; name: string; description?: string }) => call<ProjectInfo>("POST", "/api/admin/projects", input),

  definitionsPath: (key: string) => `${project(key)}/definitions`,
  createSegment: (key: string, input: { key: string; scope: Scope; description?: string }) => call<unknown>("POST", `${project(key)}/segments`, input),
  createPreference: (key: string, segment: string, input: { key: string; definition: PreferenceDefinition }) =>
    call<unknown>("POST", `${project(key)}/segments/${enc(segment)}/preferences`, input),
  publish: (key: string, segment: string, pref: string) =>
    call<{ key: string; version: number; definitionVersion: number }>("POST", `${preference(key, segment, pref)}/publish`),

  // The lifecycle: the project, its segments and each step of a preference's life.
  updateProject: (key: string, input: { name?: string; description?: string | null }) => call<ProjectInfo>("PATCH", project(key), input),
  retireProject: (key: string) => call<ProjectInfo>("POST", `${project(key)}/retire`),
  deletePreviewPath: (key: string) => `${project(key)}/delete-preview`,
  deleteProject: (key: string, confirm: string) =>
    call<{ key: string; name: string; removed: ProjectCounts; kept: { audit: number } }>("DELETE", project(key), { confirm }),
  usagePath: (key: string, quietDays: number) => `${project(key)}/usage?quietDays=${quietDays}`,
  purgeRetired: (key: string, confirm?: string) => call<PurgePlan>("POST", `${project(key)}/purge-retired`, confirm !== undefined ? { confirm } : {}),
  updateSegment: (key: string, segment: string, input: { description?: string | null; position?: number }) =>
    call<SegmentInfo>("PATCH", `${project(key)}/segments/${enc(segment)}`, input),
  renameSegment: (key: string, segment: string, input: { newKey: string; endsAt?: number }) =>
    call<{ key: string; alias: { key: string; endsAt: number | null } }>("POST", `${project(key)}/segments/${enc(segment)}/rename`, input),
  retireSegment: (key: string, segment: string) => call<SegmentInfo>("POST", `${project(key)}/segments/${enc(segment)}/retire`),
  restoreSegment: (key: string, segment: string) => call<SegmentInfo>("POST", `${project(key)}/segments/${enc(segment)}/restore`),
  preferencePath: (key: string, segment: string, pref: string) => preference(key, segment, pref),
  // A draft changes in place and can be discarded: nothing reads it yet.
  updateDraft: (key: string, segment: string, pref: string, input: { patch: RevisionPatch; note?: string }) => call<DraftUpdate>("PATCH", preference(key, segment, pref), input),
  discardDraft: (key: string, segment: string, pref: string, confirm: string) =>
    call<{ segment: string; key: string; type: string; versions: number }>("DELETE", preference(key, segment, pref), { confirm }),
  createRevision: (key: string, segment: string, pref: string, input: { patch: RevisionPatch; note?: string }) =>
    call<PendingRevision>("POST", `${preference(key, segment, pref)}/revision`, input),
  discardRevision: (key: string, segment: string, pref: string) => call<undefined>("DELETE", `${preference(key, segment, pref)}/revision`),
  publishRevision: (key: string, segment: string, pref: string) =>
    call<{ key: string; version: number; class: ChangeClass; definitionVersion: number }>("POST", `${preference(key, segment, pref)}/revision/publish`),
  move: (key: string, segment: string, pref: string, input: { to: "public" | "deprecated" | "retired"; sunsetAt?: number; replacedBy?: Address }) =>
    call<{ key: string; state: PreferenceState; definitionVersion: number }>("POST", `${preference(key, segment, pref)}/move`, input),
  renamePreference: (key: string, segment: string, pref: string, input: { newKey: string; endsAt?: number }) =>
    call<{ key: string; alias: { key: string; endsAt: number | null } }>("POST", `${preference(key, segment, pref)}/rename`, input),
  removeAlias: (key: string, segment: string, pref: string, oldKey: string) => call<undefined>("DELETE", `${preference(key, segment, pref)}/aliases/${enc(oldKey)}`),

  // Changes of stored values: each call without `confirm` is a dry run, and `confirm` is the dry run's planHash.
  migrationsPath: (key: string, segment: string, pref: string) => `${preference(key, segment, pref)}/migrations`,
  migrate: (key: string, segment: string, pref: string, input: { converter: Converter; confirm?: string }) =>
    call<MigrationPlan>("POST", `${preference(key, segment, pref)}/revision/migrate`, input),
  undoMigration: (key: string, segment: string, pref: string, confirm?: string) =>
    call<UndoPlan>("POST", `${preference(key, segment, pref)}/migration/undo`, confirm !== undefined ? { confirm } : {}),
  replace: (key: string, segment: string, pref: string, input: { by: Address; converter: Converter; sunsetAt: number; confirm?: string }) =>
    call<ReplacePlan>("POST", `${preference(key, segment, pref)}/replace`, input),

  // Functions: a test run of any source (a signed-in admin only), and a refresh of a published function. A test run
  // checks its result against `definition` (the form's values) when it is there, else against the newest saved one.
  testFunction: (key: string, segment: string, pref: string, input: { kind: FunctionKind; source: string; definition?: PreferenceDefinition }) =>
    call<FunctionTest>("POST", `${preference(key, segment, pref)}/functions/test`, input),
  // The same test run for a preference that does not exist yet (the New sheet): the key and the whole definition go in the body.
  testNewFunction: (key: string, segment: string, input: { key: string; kind: FunctionKind; source: string; definition: PreferenceDefinition }) =>
    call<FunctionTest>("POST", `${project(key)}/segments/${enc(segment)}/functions/test`, input),
  refreshFunction: (key: string, segment: string, pref: string, kind: FunctionKind) =>
    call<FunctionRefresh>("POST", `${preference(key, segment, pref)}/functions/${kind}/refresh`),

  // The definition file.
  exportPath: (key: string) => `${project(key)}/definition`,
  planDefinition: (key: string, definition: unknown, options: PlanOptions) => call<Plan>("POST", `${project(key)}/definition/plan`, { definition, ...options }),
  applyDefinition: (key: string, definition: unknown, options: PlanOptions, planHash: string) =>
    call<Applied>("PUT", `${project(key)}/definition`, { definition, ...options, plan_hash: planHash }),

  tokensPath: (key: string) => `${project(key)}/tokens`,
  createToken: (key: string, input: { name: string; scope: "rw" | "ro" }) => call<TokenCreated>("POST", `${project(key)}/tokens`, input),
  revokeToken: (key: string, id: string) => call<undefined>("DELETE", `${project(key)}/tokens/${enc(id)}`),

  adminTokensPath: "/api/admin/admin-tokens",
  createAdminToken: (input: { name: string; functions: boolean }) => call<TokenCreated>("POST", "/api/admin/admin-tokens", input),
  revokeAdminToken: (id: string) => call<undefined>("DELETE", `/api/admin/admin-tokens/${enc(id)}`),

  usersPath: (key: string, page: { prefix: string; offset: number; limit: number }) => {
    const q = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset) });
    if (page.prefix !== "") q.set("prefix", page.prefix);
    return `${project(key)}/users?${q.toString()}`;
  },
  auditPath: (key: string, query: Omit<AuditQuery, "project">) => `${project(key)}/audit?${auditQuery(query)}`,
  /** The whole audit log. `project: "none"` keeps the rows with no project: sign-ins, admin tokens and deleted projects. */
  auditLogPath: (query: AuditQuery) => `/api/admin/audit?${auditQuery(query)}`,

  // Stored values: a project-scope segment's, and one user's of a user-scope segment.
  segmentValuesPath: (key: string, segment: string) => `${project(key)}/segments/${enc(segment)}/values`,
  writeSegmentValues: (key: string, segment: string, input: ValuesWrite) => call<SegmentValues>("PATCH", `${project(key)}/segments/${enc(segment)}/values`, input),
  userValuesPath: (key: string, user: string, segment: string) => `${project(key)}/users/${enc(user)}/segments/${enc(segment)}/values`,
  writeUserValues: (key: string, user: string, segment: string, input: ValuesWrite) =>
    call<UserValues>("PATCH", `${project(key)}/users/${enc(user)}/segments/${enc(segment)}/values`, input),
};

export interface Resource<T> {
  /** The last answer for this path. While a reload runs it stays, so the screen does not flash. */
  data: T | undefined;
  error: ApiError | undefined;
  loading: boolean;
  reload: () => void;
}

/** GETs `path` and keeps the answer. `reload()` asks again. A new path drops the old answer. */
export function useGet<T>(path: string): Resource<T> {
  const [nonce, setNonce] = useState(0);
  const id = `${nonce} ${path}`;
  const [state, setState] = useState<{ id: string; path: string; data: T | undefined; error: ApiError | undefined }>({
    id: "",
    path: "",
    data: undefined,
    error: undefined,
  });
  useEffect(() => {
    const ctl = new AbortController();
    call<T>("GET", path, undefined, { signal: ctl.signal }).then(
      (data) => setState({ id, path, data, error: undefined }),
      (err: unknown) => {
        if (!ctl.signal.aborted) setState({ id, path, data: undefined, error: toApiError(err) });
      },
    );
    return () => ctl.abort();
  }, [id, path]);
  const loading = state.id !== id;
  return {
    data: state.path === path ? state.data : undefined,
    error: loading ? undefined : state.error,
    loading,
    reload: () => setNonce((n) => n + 1),
  };
}
