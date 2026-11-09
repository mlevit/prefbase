import { useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import {
  admin,
  CONVERTER_KINDS,
  ON_FAIL,
  toApiError,
  type Address,
  type ApiError,
  type ConversionSample,
  type Converter,
  type ConverterKind,
  type Definitions,
  type MigrationPlan,
  type MigrationRun,
  type OnFail,
  type PendingRevision,
  type PreferenceDefinition,
  type PreferenceDetail,
  type ReplacePlan,
  type UndoPlan,
} from "../api.js";
import { Badge, type BadgeTone } from "../components/Badge.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorState, ErrorText } from "../components/ErrorState.js";
import { CONTROL, CONTROL_HEIGHT, DateInput, Field, PlainSelect, Select } from "../components/Field.js";
import { ChevronRightIcon, PlusIcon, TrashIcon } from "../components/icons.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { Skeleton } from "../components/Spinner.js";
import { Time } from "../components/Time.js";
import { useToast } from "../components/Toast.js";
import { endOfDay, errorLines, holdsFunction, parseValueText, todayInput } from "../definition.js";
import { actorLabel, dateLabel } from "../format.js";
import { s } from "../strings.js";

const DAY_MS = 86_400_000;
/** shortcut: the server's UNDO_DAYS (domain/migrations.ts), copied for the result text. Read it from the server if it ever changes. */
const UNDO_DAYS = 30;

// ---- The converter form ----

interface TableRow {
  id: number;
  from: string;
  to: string;
}

interface ConverterForm {
  kind: ConverterKind;
  onFail: OnFail;
  rows: TableRow[];
}

/** The scalar type a `map` table maps to: the type itself, or a list's or map's item type. */
function scalarOf(def: PreferenceDefinition): string | undefined {
  return def.type === "list" || def.type === "map" ? def.element?.type : def.type;
}

/** The values a new value of the table may take, as text: the allowed values, or true and false. Undefined: any value. */
function choicesOf(def: PreferenceDefinition | undefined): string[] | undefined {
  if (def === undefined) return undefined;
  const allowed = def.constraints?.enum;
  if (allowed !== undefined) return allowed.map(String);
  return scalarOf(def) === "bool" ? ["true", "false"] : undefined;
}

/** The allowed values of `from` that `to` no longer allows: the rows a map table starts with. */
function removedValues(from: PreferenceDefinition, to: PreferenceDefinition | undefined): string[] {
  const after = to?.constraints?.enum;
  if (after === undefined) return [];
  return (from.constraints?.enum ?? []).filter((m) => !after.includes(m)).map(String);
}

function rowsOf(values: string[]): TableRow[] {
  const rows = values.map((from, i) => ({ id: i + 1, from, to: "" }));
  return rows.length > 0 ? rows : [{ id: 1, from: "", to: "" }];
}

/** A new value of the table as typed, in the type of `to`, or what to fix. The server checks it against the rules. */
function tableValue(to: PreferenceDefinition | undefined, text: string): { value: unknown } | { error: string } {
  const allowed = to?.constraints?.enum;
  if (allowed !== undefined) {
    const found = allowed.find((m) => String(m) === text);
    return found === undefined ? { error: s.migrate.invalidRow } : { value: found };
  }
  const t = to === undefined ? undefined : scalarOf(to);
  if (t === "bool") return text === "true" || text === "false" ? { value: text === "true" } : { error: s.migrate.invalidRow };
  if (t === "string") return { value: text };
  if (t === "int" || t === "double") return parseValueText(t, text, false);
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return text === "" ? { error: s.migrate.invalidRow } : { value: text };
  }
}

/** The converter the form describes, or what to fix in the table. An empty map table goes to the server, which says why. */
function converterOf(form: ConverterForm, to: PreferenceDefinition | undefined): { converter: Converter } | { error: string } {
  if (form.kind !== "map") return { converter: { kind: form.kind, onFail: form.onFail } };
  const table: Record<string, unknown> = {};
  for (const row of form.rows) {
    if (row.from === "" && row.to === "") continue;
    const parsed = tableValue(to, row.to);
    if ("error" in parsed) return { error: parsed.error };
    table[row.from] = parsed.value;
  }
  return { converter: { kind: "map", onFail: form.onFail, table } };
}

/** The converter's kind, its onFail and, for `map`, the table of old value to new value. */
function ConverterFields({
  form,
  onChange,
  kinds,
  to,
  help,
  error,
  rowError,
}: {
  form: ConverterForm;
  onChange: (form: ConverterForm) => void;
  kinds: readonly ConverterKind[];
  /** The definition the values convert to. Undefined until a replace has its target. */
  to: PreferenceDefinition | undefined;
  help: string;
  error: string | undefined;
  rowError: string | undefined;
}) {
  const choices = choicesOf(to);
  const setRow = (id: number, part: Partial<TableRow>) => onChange({ ...form, rows: form.rows.map((r) => (r.id === id ? { ...r, ...part } : r)) });
  return (
    <>
      <Field label={s.migrate.converter} help={help} error={error}>
        <Select value={form.kind} onChange={(e) => onChange({ ...form, kind: e.target.value as ConverterKind })}>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {s.migrate.kinds[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={s.migrate.onFail} help={s.migrate.onFailHelp}>
        <Select value={form.onFail} onChange={(e) => onChange({ ...form, onFail: e.target.value as OnFail })}>
          {ON_FAIL.map((o) => (
            <option key={o} value={o}>
              {s.migrate.onFails[o]}
            </option>
          ))}
        </Select>
      </Field>
      {form.kind === "map" && (
        <fieldset className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
          <legend className="px-1 text-sm font-medium">{s.migrate.table}</legend>
          <p className="-mt-1 text-xs leading-5 text-muted">{s.migrate.tableHelp}</p>
          {form.rows.map((row, i) => (
            <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
              <input
                aria-label={s.migrate.tableFrom(i + 1)}
                placeholder={s.migrate.tableFromPlaceholder}
                className={`${CONTROL} ${CONTROL_HEIGHT} font-mono`}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={row.from}
                onChange={(e) => setRow(row.id, { from: e.target.value })}
              />
              {choices !== undefined ? (
                <PlainSelect aria-label={s.migrate.tableTo(i + 1)} className="font-mono" value={row.to} onChange={(e) => setRow(row.id, { to: e.target.value })}>
                  <option value="">{s.migrate.tableChoose}</option>
                  {choices.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </PlainSelect>
              ) : (
                <input
                  aria-label={s.migrate.tableTo(i + 1)}
                  placeholder={s.migrate.tableToPlaceholder}
                  className={`${CONTROL} ${CONTROL_HEIGHT} font-mono`}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  value={row.to}
                  onChange={(e) => setRow(row.id, { to: e.target.value })}
                />
              )}
              {/* The last row cannot go: its Remove is hidden (invisible keeps the row's columns in place). */}
              <Button
                variant="ghost"
                size="icon"
                aria-label={s.migrate.removeRow(i + 1)}
                className={form.rows.length === 1 ? "invisible" : ""}
                onClick={() => onChange({ ...form, rows: form.rows.filter((r) => r.id !== row.id) })}
              >
                <TrashIcon />
              </Button>
            </div>
          ))}
          {rowError !== undefined && (
            <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
              {rowError}
            </p>
          )}
          <div>
            <Button size="sm" onClick={() => onChange({ ...form, rows: [...form.rows, { id: Math.max(0, ...form.rows.map((r) => r.id)) + 1, from: "", to: "" }] })}>
              <PlusIcon />
              {s.migrate.addRow}
            </Button>
          </div>
        </fieldset>
      )}
    </>
  );
}

// ---- The dry run ----

/** Scrolls a dry run or a result into view when it appears, and moves focus to its heading for a screen reader. */
function useReveal(shown: unknown): [RefObject<HTMLElement | null>, RefObject<HTMLHeadingElement | null>] {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (shown === undefined) return;
    section.current?.scrollIntoView?.({ block: "start" });
    heading.current?.focus({ preventScroll: true });
  }, [shown]);
  return [section, heading];
}

/** A dry run or a result: a heading that takes focus, a line under it, then the counts and the rest. */
function Outcome({
  title,
  intro,
  sectionRef,
  headingRef,
  children,
}: {
  title: string;
  intro: ReactNode;
  sectionRef: RefObject<HTMLElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section ref={sectionRef} data-dry-run aria-labelledby={id} className="flex scroll-mt-2 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id={id} ref={headingRef} tabIndex={-1} className="scroll-mt-4 text-base font-semibold outline-none">
          {title}
        </h3>
        <div className="text-sm leading-6 text-muted">{intro}</div>
      </div>
      {children}
    </section>
  );
}

type CountName = keyof typeof s.migrate.counts;

/** The counts as tiles: a name and a number each. `failed` above 0 shows in the danger colour. */
function CountTiles({ counts }: { counts: Partial<Record<CountName, number>> }) {
  const names = (Object.keys(s.migrate.counts) as CountName[]).filter((n) => counts[n] !== undefined);
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {names.map((name) => {
        const n = counts[name] ?? 0;
        return (
          <div key={name} className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border px-3 py-2">
            <dt className="text-xs leading-5 text-muted">{s.migrate.counts[name]}</dt>
            <dd className={`text-base leading-6 font-semibold tabular-nums ${name === "failed" && n > 0 ? "text-danger-soft-fg" : ""}`}>{n.toLocaleString()}</dd>
          </div>
        );
      })}
    </dl>
  );
}

const OUTCOME_TONE: Record<ConversionSample["outcome"], BadgeTone> = { converted: "success", unchanged: "neutral", defaulted: "warning", dropped: "warning", failed: "danger" };

/** Up to three stored values before and after, changed ones first. They hold no user id. */
function SampleList({ samples }: { samples: ConversionSample[] }) {
  if (samples.length === 0) return <p className="text-sm leading-6 text-muted">{s.migrate.samplesNone}</p>;
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-xs font-medium text-muted">{s.migrate.samples}</h4>
      <ul className="divide-y divide-border overflow-hidden rounded-md border border-border text-xs">
        {samples.map((sample, n) => (
          <li key={n} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
            <code className="min-w-0 font-mono wrap-anywhere">{sample.before}</code>
            <span aria-hidden="true" className="text-muted">
              <ChevronRightIcon />
            </span>
            <span className="sr-only">{s.detail.diff.after}</span>
            <code className="min-w-0 font-mono wrap-anywhere">{sample.after}</code>
            <Badge tone={OUTCOME_TONE[sample.outcome]}>{s.migrate.outcome[sample.outcome]}</Badge>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The plan hash in full: the confirm sends it back. */
function PlanHash({ hash }: { hash: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted">{s.migrate.planHash}</span>
      <code className="font-mono text-xs leading-5 break-all">{hash}</code>
      <span className="text-xs leading-5 text-muted">{s.migrate.planHashHelp}</span>
    </div>
  );
}

/**
 * The open state of a sheet that ends with a result. The page reloads only when the sheet closes, because the reload
 * can remove the sheet's trigger (a migrated revision is no longer pending) while the result still shows.
 */
function useResultSheet<T>(onDone: () => void, reset: () => void): { open: boolean; result: T | undefined; setResult: (r: T) => void; change: (next: boolean) => void } {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<T | undefined>(undefined);
  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setResult(undefined);
      reset();
    } else if (result !== undefined) {
      onDone();
    }
  };
  return { open, result, setResult, change };
}

/** Where a server error goes: the converter field, or the box above the buttons. */
function converterError(err: ApiError | undefined): string | undefined {
  return err?.code === "invalid_converter" ? errorLines(err) : undefined;
}

// ---- The in-place migration ----

function initialForm(pending: PendingRevision, from: PreferenceDefinition): ConverterForm {
  const held = pending.converter;
  const kind = held?.kind ?? pending.converters.find((k) => k !== "default") ?? "default";
  const rows =
    held?.table !== undefined
      ? Object.entries(held.table).map(([old, next], i) => ({ id: i + 1, from: old, to: typeof next === "string" ? next : JSON.stringify(next) }))
      : rowsOf(removedValues(from, pending.definition));
  return { kind, onFail: held?.onFail ?? "default", rows: rows.length > 0 ? rows : rowsOf([]) };
}

/**
 * The migration wizard of a pending migrating revision: choose the converter, run the dry run, then confirm with its
 * plan hash. The server rewrites the stored values and publishes the revision in one step.
 */
export function MigrateSheet({
  projectKey,
  detail: d,
  pending,
  trigger,
  onDone,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  pending: PendingRevision;
  trigger: ReactElement;
  onDone: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState<ConverterForm>(() => initialForm(pending, d.definition));
  // The dry run, with the converter it ran: the confirm sends that same converter.
  const [planned, setPlanned] = useState<{ converter: Converter; plan: MigrationPlan } | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [rowError, setRowError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // The result keeps the end of its undo window, from the moment it finished.
  const sheet = useResultSheet<MigrationPlan & { undoUntil: number }>(onDone, () => {
    setForm(initialForm(pending, d.definition));
    setPlanned(undefined);
    setError(undefined);
    setRowError(undefined);
  });
  const [planSection, planHeading] = useReveal(planned);
  const [doneSection, doneHeading] = useReveal(sheet.result);

  // The plan covers the converter, so a change asks for a new dry run.
  const edit = (next: ConverterForm) => {
    setForm(next);
    setPlanned(undefined);
    setError(undefined);
    setRowError(undefined);
  };

  const dryRun = async () => {
    setPlanned(undefined);
    setError(undefined);
    setRowError(undefined);
    const built = converterOf(form, pending.definition);
    if ("error" in built) return setRowError(built.error);
    setBusy(true);
    try {
      setPlanned({ converter: built.converter, plan: await admin.migrate(projectKey, d.segment, d.key, { converter: built.converter }) });
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (planned === undefined) return;
    try {
      const done = await admin.migrate(projectKey, d.segment, d.key, { converter: planned.converter, confirm: planned.plan.planHash });
      setPlanned(undefined);
      sheet.setResult({ ...done, undoUntil: Date.now() + UNDO_DAYS * DAY_MS });
      toast(s.migrate.done(d.key, done.toVersion));
    } catch (err) {
      const e = toApiError(err);
      // The values changed after the dry run: its plan is gone. Say so in the sheet, where Dry run is.
      if (e.code !== "plan_changed") throw err;
      setPlanned(undefined);
      setError(e);
    }
  };

  const p = planned?.plan;
  const result = sheet.result;
  return (
    <Sheet trigger={trigger} open={sheet.open} onOpenChange={sheet.change} title={s.migrate.title(d.key)} description={s.migrate.description(d.version, pending.version)}>
      <div className="flex min-h-0 flex-1 flex-col">
        <SheetBody>
          {result !== undefined ? (
            <Outcome title={s.migrate.doneTitle} intro={s.migrate.doneBody(result.toVersion)} sectionRef={doneSection} headingRef={doneHeading}>
              <CountTiles counts={result.counts} />
              <p className="text-sm leading-6">{s.migrate.undoWindow(dateLabel(result.undoUntil))}</p>
            </Outcome>
          ) : (
            <>
              <ConverterFields
                form={form}
                onChange={edit}
                kinds={pending.converters.length > 0 ? pending.converters : ["default"]}
                to={pending.definition}
                help={s.migrate.converterHelp}
                error={converterError(error)}
                rowError={rowError}
              />
              <div className="flex flex-col gap-1.5">
                <div>
                  <Button busy={busy} onClick={() => void dryRun()}>
                    {p === undefined ? s.migrate.dryRun : s.migrate.dryRunAgain}
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted">{s.migrate.changedClears}</p>
              </div>
              {error !== undefined && converterError(error) === undefined && <ErrorText error={error} />}
              {p !== undefined && (
                <Outcome title={s.migrate.dryRunTitle} intro={s.migrate.dryRunIntro} sectionRef={planSection} headingRef={planHeading}>
                  <CountTiles counts={p.counts} />
                  {p.counts.failed > 0 && <Banner tone="danger" title={s.migrate.abortBlocked(p.counts.failed)} />}
                  <SampleList samples={p.samples} />
                  <PlanHash hash={p.planHash} />
                </Outcome>
              )}
            </>
          )}
        </SheetBody>
        {/* Migrate shows once a dry run can run: until then the action cannot run. */}
        <SheetFooter>
          <SheetCancel>{result !== undefined ? s.common.done : s.common.cancel}</SheetCancel>
          {p !== undefined && p.counts.failed === 0 && result === undefined && (
            <ConfirmDialog
              trigger={<Button variant="primary">{s.migrate.run}</Button>}
              title={s.migrate.confirmTitle(d.key, p.toVersion)}
              body={s.migrate.confirmBody(p.counts.total, p.toVersion)}
              confirmLabel={s.migrate.run}
              onConfirm={run}
            />
          )}
        </SheetFooter>
      </div>
    </Sheet>
  );
}

// ---- The undo ----

/** The undo of the latest migration: its dry run runs when the sheet opens, then the confirm sends its plan hash. */
export function UndoSheet({ projectKey, detail: d, trigger, onDone }: { projectKey: string; detail: PreferenceDetail; trigger: ReactElement; onDone: () => void }) {
  const toast = useToast();
  const [plan, setPlan] = useState<UndoPlan | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const sheet = useResultSheet<UndoPlan>(onDone, () => {
    setPlan(undefined);
    setError(undefined);
    setAttempt((n) => n + 1);
  });
  const [planSection, planHeading] = useReveal(plan);
  const [doneSection, doneHeading] = useReveal(sheet.result);

  // The dry run writes nothing, so it runs as the sheet opens, and again on Try again.
  useEffect(() => {
    if (attempt === 0) return;
    let live = true;
    admin.undoMigration(projectKey, d.segment, d.key).then(
      (p) => live && setPlan(p),
      (err: unknown) => live && setError(toApiError(err)),
    );
    return () => {
      live = false;
    };
  }, [attempt, projectKey, d.segment, d.key]);

  const run = async () => {
    if (plan === undefined) return;
    try {
      const done = await admin.undoMigration(projectKey, d.segment, d.key, plan.planHash);
      setPlan(undefined);
      sheet.setResult(done);
      toast(s.migrate.undone(d.key));
    } catch (err) {
      const e = toApiError(err);
      if (e.code !== "plan_changed") throw err;
      setPlan(undefined);
      setError(e);
    }
  };

  const retry = () => {
    setError(undefined);
    setAttempt((n) => n + 1);
  };

  const result = sheet.result;
  return (
    <Sheet trigger={trigger} open={sheet.open} onOpenChange={sheet.change} title={s.migrate.undoTitle(d.key)} description={s.migrate.undoDescription}>
      <div className="flex min-h-0 flex-1 flex-col">
        <SheetBody>
          {result !== undefined ? (
            <Outcome title={s.migrate.undoDoneTitle} intro={s.migrate.undoDoneBody(result.toVersion)} sectionRef={doneSection} headingRef={doneHeading}>
              <CountTiles counts={result.counts} />
            </Outcome>
          ) : error !== undefined ? (
            <div className="flex flex-col items-start gap-3">
              <ErrorText error={error} />
              <Button onClick={retry}>{s.common.retry}</Button>
            </div>
          ) : plan === undefined ? (
            <Skeleton rows={2} />
          ) : (
            <Outcome
              title={s.migrate.dryRunTitle}
              intro={
                <>
                  <p>{s.migrate.undoVersions(plan.fromVersion, plan.toVersion, plan.restoresVersion)}</p>
                  <p>{s.migrate.undoExpires(dateLabel(plan.expiresAt))}</p>
                </>
              }
              sectionRef={planSection}
              headingRef={planHeading}
            >
              <CountTiles counts={plan.counts} />
              <PlanHash hash={plan.planHash} />
            </Outcome>
          )}
        </SheetBody>
        <SheetFooter>
          <SheetCancel>{result !== undefined ? s.common.done : s.common.cancel}</SheetCancel>
          {plan !== undefined && result === undefined && (
            <ConfirmDialog
              trigger={<Button variant="primary">{s.migrate.undoRun}</Button>}
              title={s.migrate.undoConfirmTitle(d.key)}
              body={s.migrate.undoConfirmBody(plan.counts.restored, plan.toVersion)}
              confirmLabel={s.migrate.undoRun}
              onConfirm={run}
            />
          )}
        </SheetFooter>
      </div>
    </Sheet>
  );
}

// ---- The replace ----

type Candidate = Definitions["preferences"][number];

const addressText = (a: Address) => `${a.segment}/${a.key}`;

/**
 * Another public preference of the same scope takes over: a dry run, then the confirm with its plan hash. No route
 * names the converter kinds that fit two preferences, so every kind is offered and the dry run names the ones that fit.
 */
export function ReplaceSheet({
  projectKey,
  detail: d,
  candidates,
  trigger,
  onDone,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  candidates: Candidate[];
  trigger: ReactElement;
  onDone: () => void;
}) {
  const toast = useToast();
  // The server's default: keep each value that fits, drop the rest.
  const blank = (): ConverterForm => ({ kind: "default", onFail: "drop", rows: rowsOf([]) });
  const [target, setTarget] = useState("");
  const [form, setForm] = useState<ConverterForm>(blank);
  const [sunsetOn, setSunsetOn] = useState("");
  // The dry run, with the request it ran: the confirm sends that same request.
  const [planned, setPlanned] = useState<{ input: { by: Address; converter: Converter; sunsetAt: number }; plan: ReplacePlan } | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [checks, setChecks] = useState<{ target?: string; sunset?: string; rows?: string }>({});
  const [busy, setBusy] = useState(false);
  const sheet = useResultSheet<ReplacePlan>(onDone, () => {
    setTarget("");
    setForm(blank());
    setSunsetOn("");
    setPlanned(undefined);
    setError(undefined);
    setChecks({});
  });
  const [planSection, planHeading] = useReveal(planned);
  const [doneSection, doneHeading] = useReveal(sheet.result);

  const chosen = candidates.find((c) => `${c.segment}/${c.key}` === target);
  const cleared = () => {
    setPlanned(undefined);
    setError(undefined);
    setChecks({});
  };

  const dryRun = async () => {
    cleared();
    const built = converterOf(form, chosen?.definition);
    const sunsetAt = endOfDay(sunsetOn);
    const found = {
      ...(chosen === undefined ? { target: s.migrate.replaceChooseFirst } : {}),
      ...(sunsetAt === undefined ? { sunset: s.migrate.replaceSunsetMissing } : {}),
      ...("error" in built ? { rows: built.error } : {}),
    };
    if (chosen === undefined || sunsetAt === undefined || "error" in built) return setChecks(found);
    const input = { by: { segment: chosen.segment, key: chosen.key }, converter: built.converter, sunsetAt };
    setBusy(true);
    try {
      setPlanned({ input, plan: await admin.replace(projectKey, d.segment, d.key, input) });
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (planned === undefined) return;
    try {
      const done = await admin.replace(projectKey, d.segment, d.key, { ...planned.input, confirm: planned.plan.planHash });
      setPlanned(undefined);
      sheet.setResult(done);
      toast(s.migrate.replaced(d.key, addressText(done.to)));
    } catch (err) {
      const e = toApiError(err);
      if (e.code !== "plan_changed") throw err;
      setPlanned(undefined);
      setError(e);
    }
  };

  const sunsetError = error?.code === "invalid_request" && /sunset/i.test(error.message) ? errorLines(error) : checks.sunset;
  const fieldError = converterError(error) ?? sunsetError;
  const p = planned?.plan;
  const result = sheet.result;
  return (
    <Sheet trigger={trigger} open={sheet.open} onOpenChange={sheet.change} title={s.migrate.replaceTitle(d.key)} description={s.migrate.replaceDescription}>
      <div className="flex min-h-0 flex-1 flex-col">
        <SheetBody>
          {result !== undefined ? (
            <Outcome title={s.migrate.replaceDoneTitle} intro={s.migrate.replaceDoneBody(addressText(result.to))} sectionRef={doneSection} headingRef={doneHeading}>
              <CountTiles counts={result.counts} />
            </Outcome>
          ) : (
            <>
              <Field label={s.migrate.replaceWith} help={s.migrate.replaceWithHelp} error={checks.target}>
                <Select
                  className="font-mono"
                  value={target}
                  onChange={(e) => {
                    const next = candidates.find((c) => `${c.segment}/${c.key}` === e.target.value);
                    setTarget(e.target.value);
                    setForm({ ...form, rows: rowsOf(removedValues(d.definition, next?.definition)) });
                    cleared();
                  }}
                >
                  <option value="">{s.migrate.replaceChoose}</option>
                  {candidates.map((c) => (
                    <option key={`${c.segment}/${c.key}`} value={`${c.segment}/${c.key}`}>
                      {`${c.segment}/${c.key}`}
                    </option>
                  ))}
                </Select>
              </Field>
              <ConverterFields
                form={form}
                onChange={(next) => {
                  setForm(next);
                  cleared();
                }}
                kinds={CONVERTER_KINDS}
                to={chosen?.definition}
                help={s.migrate.replaceConverterHelp}
                error={converterError(error)}
                rowError={checks.rows}
              />
              <Field label={s.migrate.replaceSunset} help={s.migrate.replaceSunsetHelp} error={sunsetError}>
                <DateInput
                  min={todayInput()}
                  value={sunsetOn}
                  onChange={(e) => {
                    setSunsetOn(e.target.value);
                    cleared();
                  }}
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <div>
                  <Button busy={busy} onClick={() => void dryRun()}>
                    {p === undefined ? s.migrate.dryRun : s.migrate.dryRunAgain}
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted">{s.migrate.changedClears}</p>
              </div>
              {error !== undefined && fieldError === undefined && <ErrorText error={error} />}
              {p !== undefined && (
                <Outcome title={s.migrate.dryRunTitle} intro={s.migrate.dryRunIntro} sectionRef={planSection} headingRef={planHeading}>
                  <CountTiles counts={p.counts} />
                  {p.counts.failed > 0 && <Banner tone="danger" title={s.migrate.abortBlocked(p.counts.failed)} />}
                  <SampleList samples={p.samples} />
                  <PlanHash hash={p.planHash} />
                </Outcome>
              )}
            </>
          )}
        </SheetBody>
        <SheetFooter>
          <SheetCancel>{result !== undefined ? s.common.done : s.common.cancel}</SheetCancel>
          {p !== undefined && p.counts.failed === 0 && result === undefined && (
            <ConfirmDialog
              trigger={<Button variant="primary">{s.migrate.replaceRun}</Button>}
              title={s.migrate.replaceConfirmTitle(d.key, addressText(p.to))}
              body={s.migrate.replaceConfirmBody(addressText(p.to))}
              confirmLabel={s.migrate.replaceRun}
              onConfirm={run}
            />
          )}
        </SheetFooter>
      </div>
    </Sheet>
  );
}

/** The preferences that can take over from `d`: public, of the same scope, and not `d` itself. */
export function replaceCandidates(d: PreferenceDetail, definitions: Definitions): Candidate[] {
  return definitions.preferences.filter((p) => p.state === "public" && p.scope === d.scope && !(p.segment === d.segment && p.key === d.key));
}

// ---- The runs, the undo and the forward sync on the preference page ----

const RUN_TONE: Record<MigrationRun["state"], BadgeTone> = { running: "accent", done: "success", failed: "danger", undone: "neutral" };

function kindOf(converter: unknown): string {
  const kind = typeof converter === "object" && converter !== null ? (converter as { kind?: unknown }).kind : undefined;
  return typeof kind === "string" ? kind : "";
}

/**
 * Why the latest migration cannot be undone now, or undefined when Undo can show. The server undoes only the latest
 * done in-place run, while its version is current, with no pending revision, within 30 days.
 */
function undoBlocked(d: PreferenceDetail, run: MigrationRun, tokenUser: boolean, now = Date.now()): string | undefined {
  if (run.undoUntil === null || now >= run.undoUntil) return s.migrate.undoOver;
  if (d.version !== run.toVersion) return s.migrate.undoNewer;
  if (d.pending !== null) return s.migrate.undoPending;
  // The undo publishes the old definition again: with function code in it, only a person who signed in may.
  if (tokenUser && holdsFunction(d.versions.find((v) => v.version === run.fromVersion)?.definition)) return s.migrate.undoTokenLocked;
  return undefined;
}

/** The migration and replace runs of a preference, the newest first, with the undo of the latest migration. */
export function MigrationsCard({
  projectKey,
  detail: d,
  runs,
  error,
  onRetry,
  readOnly,
  tokenUser,
  onChanged,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  runs: MigrationRun[] | undefined;
  error: ApiError | undefined;
  onRetry: () => void;
  readOnly: boolean;
  tokenUser: boolean;
  onChanged: () => void;
}) {
  if (error !== undefined) return <ErrorState error={error} onRetry={onRetry} />;
  // Most preferences never migrate: the card shows only once a run exists.
  if (runs === undefined || runs.length === 0) return null;
  const latest = runs.find((r) => r.kind === "in_place" && r.state === "done");
  const served = d.state === "public" || d.state === "deprecated";
  return (
    <Card title={s.migrate.runs} intro={s.migrate.runsIntro}>
      <ul className="divide-y divide-border rounded-md border border-border">
        {runs.map((r) => {
          const blocked = r === latest ? undoBlocked(d, r, tokenUser) : undefined;
          return (
            <li key={r.id} className="flex flex-col gap-2 px-3 py-2.5 text-sm sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 flex-col gap-0.5">
                {/* From sm the Undo button sits beside this line: the line is as tall as the button, so they share a centre line. */}
                <span className={`flex flex-wrap items-center gap-2 font-medium ${r === latest ? "sm:min-h-8 sm:pointer-coarse:min-h-11" : ""}`}>
                  <span className="break-words">{r.kind === "replace" && r.replacedBy !== null ? s.migrate.runReplace(addressText(r.replacedBy)) : s.migrate.runInPlace(r.fromVersion, r.toVersion)}</span>
                  <Badge tone={RUN_TONE[r.state]}>{s.migrate.runState[r.state]}</Badge>
                </span>
                <span className="text-xs leading-5 text-muted">
                  {s.migrate.runCounts(r.counts)}. {s.migrate.runConverter(kindOf(r.converter))}.
                </span>
                <span className="text-xs leading-5 text-muted">
                  <Time at={r.startedAt} text={(when) => s.migrate.runBy(actorLabel(r.startedBy), when)} />
                  {r.undoneAt !== null && (
                    <>
                      {" · "}
                      <Time at={r.undoneAt} text={s.migrate.runUndoneAt} />
                    </>
                  )}
                </span>
                {r === latest && blocked === undefined && r.undoUntil !== null && <span className="text-xs leading-5">{s.migrate.runUndoUntil(dateLabel(r.undoUntil))}</span>}
                {r === latest && served && !readOnly && blocked !== undefined && <span className="text-xs leading-5 text-muted">{blocked}</span>}
              </div>
              {r === latest && served && !readOnly && blocked === undefined && (
                <UndoSheet
                  projectKey={projectKey}
                  detail={d}
                  onDone={onChanged}
                  trigger={
                    <Button size="sm" aria-label={s.migrate.undoLabel(r.toVersion)} className="self-start">
                      {s.migrate.undo}
                    </Button>
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/**
 * What happens to a write of a deprecated preference that names its replacement: a replace run copies each write
 * forward while the replacement is served. A deprecation alone copies nothing.
 */
export function ForwardNote({ detail: d, runs, definitions }: { detail: PreferenceDetail; runs: MigrationRun[] | undefined; definitions: Definitions }) {
  const by = d.deprecated?.replacedBy ?? null;
  if (d.state !== "deprecated" || by === null || runs === undefined) return null;
  const target = addressText(by);
  const run = runs.find((r) => r.kind === "replace" && r.state === "done" && r.replacedBy !== null && addressText(r.replacedBy) === target);
  if (run === undefined) return <p>{s.migrate.forwardNone(target)}</p>;
  const state = definitions.preferences.find((p) => p.segment === by.segment && p.key === by.key)?.state;
  if (state === "public" || state === "deprecated") return <p>{s.migrate.forwardOn(target, kindOf(run.converter))}</p>;
  return <p>{s.migrate.forwardStopped(target, state === undefined ? "" : s.preferences.state[state].toLowerCase())}</p>;
}
