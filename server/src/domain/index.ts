export { listAudit, listProjectAudit, writeAudit } from "./audit.js";
export type { AuditEntry, AuditFilter, AuditRecord } from "./audit.js";
export { createPreference, createProject, createSegment, listDefinitions, publishPreference } from "./definitions.js";
export { getAppUser, getProjectInfo, listProjects, listUsers } from "./listings.js";
export type { AppUserInfo, ProjectInfo } from "./listings.js";
export type { DefinitionListing, Preference, Project, Published, Segment } from "./definitions.js";
export { PrefbaseError } from "./errors.js";
export type { ErrorCode, PrefbaseErrorInit } from "./errors.js";
export { canonicalJson, etagOf, etagOfJson } from "./etag.js";
export type { Deprecation } from "./lookup.js";
export * from "./types.js";
export { describeDefinition, hasNestedQuantifier, MAX_PATTERN_LENGTH, MAX_VALUE_BYTES, PATTERN_INPUT_CAP, validateDefinition, validateKey, validateValue } from "./validate.js";
export { adminSetValues, explainValue, LAST_SEEN_INTERVAL_MS, OPTIONS_REFRESH_AGE_MS, resolveSegment, resolveSegmentRead, setValues } from "./values.js";
export type { Explanation, FunctionExplanation, PreferenceMeta, ResolvedSegment, ResolveInput, SegmentAddress, Source, WriteInput } from "./values.js";
// Lifecycle: state moves, revisions, change classes, impact, aliases, usage and retention.
export { removeAlias, renamePreference, renameSegment } from "./aliases.js";
export type { Renamed } from "./aliases.js";
export { classifyChange, CONVERTER_KINDS, convertersFor } from "./classify.js";
export type { ChangeClass, ChangeClassification, ConverterKind } from "./classify.js";
export { impactPreview, READERS_WINDOW_DAYS, SAMPLE_MAX_CHARS } from "./impact.js";
export type { ImpactPreview, ImpactSample } from "./impact.js";
export { DAY_MS, deprecatePreference, movePreference, restorePreference, RESTORE_WINDOW_DAYS, retirePreference } from "./lifecycle.js";
export type { DeprecateOptions, LifecycleState, PreferenceAddress } from "./lifecycle.js";
export { expireUndoCopies, purgeRetired } from "./retention.js";
export type { PurgePlan } from "./retention.js";
export { createRevision, diffRevision, discardRevision, publishRevision } from "./revisions.js";
export type { PublishedRevision, Revision, RevisionDiff, RevisionInput, RevisionPatch } from "./revisions.js";
export { discardDraft, DRAFT_REFERENCES, updateDraft } from "./drafts.js";
export type { DiscardedDraft, DraftUpdate } from "./drafts.js";
// Migrations of stored values: converters, in-place runs, undo and replace.
export { convertValue, fittingConverters, ON_FAIL, parseConverter } from "./converters.js";
export type { Conversion, Converter, OnFail, Outcome } from "./converters.js";
export { failStaleRuns, listMigrations, migratePreference, replacePreference, undoMigration, UNDO_DAYS } from "./migrations.js";
export type { ConversionCounts, ConversionSample, MigrationInfo, MigrationPlan, ReplacePlan, UndoPlan } from "./migrations.js";
export { allowedMoves, MOVES } from "./states.js";
export type { MoveVerb } from "./states.js";
export { readyToRetire, READ_INTERVAL_MS, recordRead, usageOf } from "./usage.js";
export type { RetireCandidate, Usage } from "./usage.js";
// Admin changes of segments and projects, the detail of one preference, and the definition file.
export { restoreSegment, retireSegment, updateSegment } from "./segments.js";
export type { SegmentInfo } from "./segments.js";
export { deletePreview, deleteProject, PROJECT_TABLES, retireProject, updateProject } from "./projects.js";
export type { DeletedProject, DeletePreview, ProjectCounts } from "./projects.js";
export { pendingRevision, preferenceDetail } from "./detail.js";
export type { PendingRevision, PreferenceDetail, VersionInfo } from "./detail.js";
export { applyDefinition, exportDefinition, pathOf, planDefinition } from "./definition-file.js";
// Options and default functions: the definition rules, the result checks, the guard and the cache of results.
export {
  checkDefaultResult,
  checkOptionsList,
  checkTestRun,
  forAudit,
  FUNCTION_RETRY_SECONDS,
  FUNCTION_SOURCE_MAX_BYTES,
  FUNCTION_TTL_DEFAULT_SECONDS,
  FUNCTION_TTL_MAX_SECONDS,
  FUNCTION_TTL_MIN_SECONDS,
  FUNCTION_NEEDS_SESSION,
  functionNeedsSession,
  functionStatus,
  holdsFunction,
  isOffered,
  itemsOf,
  loadFunctionStates,
  NULL_RESULT_REFUSED,
  OPTION_KEY_MAX,
  OPTION_LABEL_MAX,
  OPTIONS_MAX_BYTES,
  OPTIONS_MAX_ITEMS,
  saveFunctionFailure,
  saveFunctionSuccess,
  sourceHash,
  trimSource,
} from "./functions.js";
export type { DefaultState, FunctionRef, FunctionSource, FunctionState, FunctionStates, FunctionStatus, OptionsState } from "./functions.js";
export type { LoadedPreference } from "./lookup.js";
export { assertActive, getPreferenceRow, getProject, getSegment, loadPreferences, loadVersion } from "./lookup.js";
export type { ApplyResult, Blocked, DefinitionFile, DefinitionPlan, FilePreference, FileSegment, PlanAction, PlanItem, PlanOptions, PlanSummary } from "./definition-file.js";
