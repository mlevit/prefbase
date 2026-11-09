import type { AuditEntry, PreferenceDefinition } from "./api.js";
import { s } from "./strings.js";

/** "3 minutes ago", or the date for anything older than a week. */
export function relativeTime(at: number, now = Date.now()): string {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 45) return s.time.justNow;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return s.time.minutes(minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return s.time.hours(hours);
  const days = Math.round(hours / 24);
  if (days < 7) return s.time.days(days);
  return new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** The full local date and time with the time zone, such as "Nov 6, 2026, 11:40 PM EST": the title of a `<time>`. */
export function fullTime(at: number): string {
  return new Date(at).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** A day, such as "Dec 6, 2026", for a sunset or an end date. */
export function dateLabel(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** The type as one short word: `int`, `list<string>`, `map<object>`, with `?` when it can be null. */
export function typeLabel(def: PreferenceDefinition): string {
  const base = def.type === "list" || def.type === "map" ? `${def.type}<${def.element?.type ?? "?"}>` : def.type;
  return def.nullable === true ? `${base}?` : base;
}

const SUMMARY_MAX = 80;

/** The default value on one line, cut to fit a row. */
export function defaultSummary(value: unknown): string {
  const text = value === undefined ? "" : JSON.stringify(value);
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
}

/** The field names of a list or map of objects, in the definition's order, for `optionPreview`. Empty for any other type. */
export function fieldOrder(def: Pick<PreferenceDefinition, "element">): string[] {
  return def.element?.type === "object" ? Object.keys(def.element.fields) : [];
}

/**
 * One option's value on one line: a scalar as its text, an object as `name: Ann, age: 4`. `order` lists the element's
 * field names, so every preview of a list shows the fields in the same order. Fields it does not name come after.
 */
export function optionPreview(value: unknown, order: readonly string[] = []): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return typeof value === "string" ? value : JSON.stringify(value);
  const obj = value as Record<string, unknown>;
  const keys = [...order.filter((k) => Object.hasOwn(obj, k)), ...Object.keys(obj).filter((k) => !order.includes(k))];
  return keys
    .map((k) => {
      const v = obj[k];
      return s.values.entry(k, typeof v === "string" ? v : JSON.stringify(v));
    })
    .join(", ");
}

/** A function of a definition in a diff: its size, its freshness and its fallback, not its whole code. */
export function functionSummary(spec: unknown): string {
  const source = field(spec, "source");
  const ttl = field(spec, "ttlSeconds");
  const fallback = field(spec, "fallback");
  const code = typeof source === "string" ? source : "";
  return s.detail.functionSummary(code.split("\n").length, [...code].length, typeof ttl === "number" ? ttl : undefined, Array.isArray(fallback) ? fallback.length : undefined);
}

/** How the audit log names who acted: `admin:root` is "root". `tokenName` is the server's `actorName` of a token. */
export function actorLabel(actor: string, tokenName?: string): string {
  const [kind, ...rest] = actor.split(":");
  const name = rest.join(":");
  switch (kind) {
    case "admin":
      return name;
    case "proxy":
      return s.audit.actorProxy(name);
    case "token":
      return tokenName !== undefined ? s.audit.actorTokenNamed(tokenName) : s.audit.actorToken(name.slice(0, 8));
    case "anonymous":
      return s.audit.actorAnonymous;
    case "system":
      return s.audit.actorSystem;
    default:
      return actor;
  }
}

/**
 * Where an audit row acted, as "project / segment/key": the project (unless `withProject` is false), then the segment
 * and the preference key that the row stores. A row that stores neither gives the project alone, or "".
 */
export function auditContext(entry: AuditEntry, withProject = true): string {
  const { before, after } = entry;
  let place = "";
  if (entry.targetKind === "segment") {
    // values.update names its segment as `segment`, a segment's own rows as `key`.
    place = text(field(after, "segment")) || text(field(after, "key")) || text(field(before, "key"));
  } else if (entry.targetKind === "preference") {
    // A replace stores the preference it replaces as `from`.
    const v = [after, before, field(after, "from")].find((x) => text(field(x, "segment")) !== "");
    if (v !== undefined) place = [text(field(v, "segment")), text(field(v, "key")) || text(field(v, "alias"))].filter((p) => p !== "").join("/");
  }
  return [withProject ? (entry.project ?? "") : "", place].filter((p) => p !== "").join(" / ");
}

function field(v: unknown, name: string): unknown {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>)[name] : undefined;
}

function text(v: unknown): string {
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}

/** The counts of a migration, an undo or a replace as one list, such as "2 converted, 1 reset to default". Zeros are left out. */
function countsText(counts: unknown): string {
  const part = s.audit.actions.countPart;
  const names = Object.keys(part) as (keyof typeof part)[];
  const parts = names.flatMap((name) => {
    const n = Number(field(counts, name) ?? 0);
    return n > 0 ? [part[name](n)] : [];
  });
  return parts.length > 0 ? parts.join(", ") : s.audit.actions.noValues;
}

/** The class of a change, as the badge names it, in lower case for a sentence. */
function classWord(v: unknown): string {
  return v === "safe" || v === "widening" || v === "migrating" ? s.detail.classes[v].toLowerCase() : text(v);
}

/**
 * One readable sentence for an audit entry, for every action the server records in a project's log. A preference is
 * named "segment/key", as everywhere else in the UI. An action the UI does not know shows its code.
 */
export function auditText(entry: AuditEntry): string {
  const { before, after } = entry;
  const a = s.audit.actions;
  /** "segment/key" of a preference in `v`, from its `segment` and `key` (or another field for the key). */
  const addr = (v: unknown, keyField = "key") => `${text(field(v, "segment"))}/${text(field(v, keyField))}`;
  const version = Number(field(after, "version") ?? field(before, "version") ?? 0);
  switch (entry.action) {
    case "project.create":
      return a.projectCreate(text(field(after, "key")));
    case "project.update":
      return field(before, "name") !== field(after, "name") ? a.projectRename(text(field(before, "name")), text(field(after, "name"))) : a.projectDescribe;
    case "project.retire":
      return a.projectRetire;
    case "project.purge_retired":
      return a.projectPurge(Number(field(after, "total") ?? 0));
    case "project.delete": {
      const removed = field(after, "removed");
      return a.projectDelete(text(field(after, "key")), Number(field(removed, "preferences") ?? 0), Number(field(removed, "users") ?? 0));
    }
    case "segment.create":
      return a.segmentCreate(text(field(after, "key")), field(after, "scope") === "project" ? s.preferences.scopeProject.toLowerCase() : s.preferences.scopeUser.toLowerCase());
    case "segment.update": {
      const key = text(field(after, "key"));
      const parts: string[] = [];
      if (field(before, "description") !== field(after, "description")) parts.push(a.segmentDescribe(key));
      if (field(before, "position") !== field(after, "position")) parts.push(a.segmentMove(key, Number(field(after, "position") ?? 0)));
      return parts.length > 0 ? parts.join(". ") : a.segmentDescribe(key);
    }
    case "segment.rename":
      return a.segmentRename(text(field(before, "key")), text(field(after, "key")));
    case "segment.retire":
      return a.segmentRetire(text(field(after, "key")));
    case "segment.restore":
      return a.segmentRestore(text(field(after, "key")));
    case "preference.create":
      return a.preferenceCreate(addr(after));
    case "preference.draft_update":
      return a.draftUpdate(addr(after));
    // The draft's row is gone, so the sentence comes from `before`.
    case "preference.discard":
      return a.preferenceDiscard(addr(before));
    case "preference.publish":
      return a.preferencePublish(addr(after), version);
    case "preference.deprecate": {
      const sunset = field(after, "sunsetAt");
      const replacement = field(after, "replacedBy");
      const extra = [
        ...(typeof sunset === "number" ? [a.deprecateSunset(dateLabel(sunset))] : []),
        ...(replacement !== null && typeof replacement === "object" ? [a.deprecateReplacement(addr(replacement))] : []),
      ];
      return [a.preferenceDeprecate(addr(after)), ...extra].join(", ");
    }
    case "preference.retire":
      return a.preferenceRetire(addr(after));
    case "preference.restore": {
      const state = field(after, "state");
      return a.preferenceRestore(addr(after), state === "public" || state === "deprecated" ? s.preferences.state[state].toLowerCase() : text(state));
    }
    case "preference.rename":
      return a.preferenceRename(addr(before), text(field(after, "key")));
    case "preference.revision.create":
      return a.revisionCreate(addr(after), version, classWord(field(after, "class")));
    case "preference.revision.discard":
      return a.revisionDiscard(addr(before), version);
    case "preference.revision.publish":
      return a.revisionPublish(addr(after), version, classWord(field(after, "class")));
    case "alias.remove":
      return a.aliasRemove(field(before, "segment") === undefined ? text(field(before, "alias")) : addr(before, "alias"));
    // A change of stored values: the counts, the converter and the versions. The row never holds a value.
    case "preference.migrate":
      return a.migrate(addr(after), Number(field(after, "toVersion") ?? 0), text(field(field(after, "converter"), "kind")), countsText(field(after, "counts")));
    case "preference.migration.undo":
      return a.migrationUndo(addr(after), version, countsText(field(after, "counts")));
    case "preference.replace":
      return a.replace(addr(field(after, "from")), addr(field(after, "to")), countsText(field(after, "counts")));
    case "definition.apply":
      return a.definitionApply(Number(field(field(after, "summary"), "changes") ?? 0), field(after, "force") === true);
    case "token.create":
      return a.tokenCreate(text(field(after, "name")), field(after, "scope") === "ro" ? s.tokens.ro.toLowerCase() : s.tokens.rw.toLowerCase());
    case "token.revoke":
      return a.tokenRevoke(text(field(after, "name")));
    // These rows have no project, so only the Audit page shows them.
    case "admin.setup":
      return a.adminSetup;
    case "admin.login":
      return a.adminLogin;
    case "admin.login_failed":
      return a.adminLoginFailed;
    case "admin_token.create":
      return a.adminTokenCreate(text(field(after, "name")), field(after, "functions") === true);
    case "admin_token.revoke":
      return a.adminTokenRevoke(text(field(after, "name")));
    case "preference.function.test":
    case "preference.function.refresh": {
      const outcome = field(after, "ok") === true ? a.functionPassed : a.functionFailed(text(field(after, "code")));
      const say = entry.action === "preference.function.test" ? a.functionTest : a.functionRefresh;
      return say(text(field(after, "kind")), addr(after), outcome);
    }
    case "preference.function.refresh_failed":
      return a.functionRefreshFailed(text(field(after, "kind")), addr(after), text(field(after, "code")));
    case "values.update": {
      const list = (v: unknown) => (Array.isArray(v) ? v.map(text) : []);
      const keys = [...list(field(after, "set")), ...list(field(after, "unset"))];
      const segment = text(field(after, "segment"));
      if (field(after, "scope") !== "project") return a.valuesUser(segment, keys.join(", "));
      const was = field(entry.before, "values");
      const now = field(after, "values");
      return a.valuesProject(segment, keys.map((k) => a.valueChange(k, defaultSummary(field(was, k)), defaultSummary(field(now, k)))).join(", "));
    }
    default:
      return a.other(entry.action);
  }
}
