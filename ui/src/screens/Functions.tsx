import { useId, useState } from "react";
import {
  admin,
  ApiError,
  sentence,
  toApiError,
  type FunctionKind,
  type FunctionStatus,
  type FunctionTest,
  type OfferedOptions,
  type OptionItem,
  type PreferenceDetail,
} from "../api.js";
import { Badge, type BadgeTone } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { CodeEditor, CodeView } from "../components/Code.js";
import { ErrorText } from "../components/ErrorState.js";
import { CONTROL, CONTROL_HEIGHT, Field, Input } from "../components/Field.js";
import { ChevronRightIcon, PlusIcon, TrashIcon } from "../components/icons.js";
import { Switch } from "../components/Switch.js";
import { Time } from "../components/Time.js";
import { useToast } from "../components/Toast.js";
import { OptionChips, ValueView } from "../components/Value.js";
import { fallbackEmpty, optionKind, optionRows, sameOptions, trimSource, type FormField, type OptionKind, type OptionRow, type PreferenceForm } from "../definition.js";
import { fieldOrder } from "../format.js";
import { s } from "../strings.js";
import type { TestTarget } from "./PreferenceSheets.js";

/**
 * The function screens, loaded on demand: the code editor of the preference form, the test run, and the Functions card
 * of the preference page. The upstream design notes, "Functions", has the server's rules.
 */

const KINDS: FunctionKind[] = ["options", "default"];

// ---- The test run ----

interface TestRun {
  busy: boolean;
  result: FunctionTest | undefined;
  error: ApiError | undefined;
  start: () => void;
}

/**
 * Runs a test of function code on the server and keeps its answer. `run` is undefined where no test can run. It gives
 * undefined for a call that cannot start, such as a form with a field error: nothing is sent then. `onDone` gets each
 * answer the server sends.
 */
function useFunctionTest(run: (() => Promise<FunctionTest> | undefined) | undefined, onDone?: (result: FunctionTest) => void): TestRun {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<FunctionTest | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const start = async () => {
    if (run === undefined) return;
    setError(undefined);
    setResult(undefined);
    const call = run();
    if (call === undefined) return;
    setBusy(true);
    try {
      const answer = await call;
      setResult(answer);
      onDone?.(answer);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, result, error, start: () => void start() };
}

function TestButton({ kind, test }: { kind: FunctionKind; test: TestRun }) {
  return (
    <Button size="sm" aria-label={s.functions.testLabel(kind)} busy={test.busy} onClick={test.start}>
      {s.functions.test}
    </Button>
  );
}

/**
 * The fallback of the form beside a test of its options function: what an option is, its rows, the result that filled
 * them, and Replace.
 */
interface FallbackLink {
  kind: OptionKind;
  rows: OptionRow[];
  filledBy: FunctionTest | undefined;
  replace: (result: FunctionTest, items: OptionItem[]) => void;
}

/**
 * What a test run gave: passed or failed and how long it took, the result (the options with their labels, or the
 * default value) or the error with its code and hint, the console lines and each fetch. An object option shows its
 * label, or else its fields in `order`. With `fallback`, a result that differs from the fallback list offers Replace
 * with this result, and a result that filled it says so.
 */
function TestResult({ kind, test, fallback, order }: { kind: FunctionKind; test: TestRun; fallback?: FallbackLink; order: string[] }) {
  if (test.error !== undefined) return <ErrorText error={test.error} />;
  const r = test.result;
  if (r === undefined) return null;
  const items = kind === "options" && r.ok && Array.isArray(r.result) ? (r.result as OptionItem[]) : undefined;
  const failed = !r.ok && r.error !== null ? new ApiError(422, r.error.code, sentence(r.error.message), r.error.hint ?? s.functions.runHints[r.error.code]) : undefined;
  const same = items !== undefined && fallback !== undefined && sameOptions(fallback.kind, fallback.rows, items);
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-surface p-3" data-function-result>
      <div role="status" className="flex flex-wrap items-center gap-2">
        <Badge tone={r.ok ? "success" : "danger"}>{r.ok ? s.functions.passed : s.functions.failed}</Badge>
        <span className="text-xs leading-5 text-muted">{s.functions.took(r.durationMs, r.cpuMs)}</span>
      </div>
      {items !== undefined && (
        <div className="flex flex-col gap-2">
          <p className="text-sm leading-5 font-medium">{s.functions.resultOptions(items.length)}</p>
          <OptionChips items={items} order={order} />
          {fallback !== undefined && items.length > 0 && !same && (
            <div>
              <Button size="sm" onClick={() => fallback.replace(r, items)}>
                {s.functions.replaceFallback}
              </Button>
            </div>
          )}
          {fallback !== undefined && same && fallback.filledBy === r && <p className="text-xs leading-5 text-muted">{s.functions.fallbackFilled}</p>}
        </div>
      )}
      {r.ok && kind === "default" && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">{s.functions.resultDefault}</span>
          <ValueView value={r.result} />
        </div>
      )}
      {failed !== undefined && <ErrorText error={failed} />}
      {r.logs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs leading-5 font-medium text-muted">{s.functions.console}</p>
          <pre
            tabIndex={0}
            role="region"
            aria-label={`${s.functions.console}: ${s.functions.kinds[kind]}`}
            data-scroll
            className="max-h-48 overflow-auto rounded-md border border-border bg-surface-2 p-2 font-mono text-xs leading-5 text-fg"
          >
            {r.logs.join("\n")}
          </pre>
        </div>
      )}
      {r.fetches.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs leading-5 font-medium text-muted">{s.functions.fetches}</p>
          <ul className="flex flex-col gap-1.5 text-xs leading-5">
            {r.fetches.map((f, i) => (
              <li key={i} className="flex min-w-0 flex-col">
                <code className="font-mono break-all text-fg">{s.functions.fetchLine(f.method, f.host, f.path)}</code>
                <span className={f.refused === true || f.error !== undefined ? "text-danger-soft-fg" : "text-muted"}>
                  {f.refused === true ? s.functions.fetchRefused : s.functions.fetchStatus(f.status, f.ms, f.bytes)}
                  {f.error !== undefined ? `. ${sentence(f.error)}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---- The form ----

/** The props of the fallback editors: what an option is, its rows, and the error at them. */
interface FallbackProps {
  kind: OptionKind;
  rows: OptionRow[];
  setRows: (rows: OptionRow[]) => void;
  error: string | undefined;
}

/**
 * The fallback options of an options function, closed under "If the function fails": a value and an optional label
 * per row, or a toggle per value of a bool. An error opens it, so a failed save can focus its first row.
 */
function FallbackSection(props: FallbackProps) {
  const { rows, error } = props;
  const [open, setOpen] = useState(false);
  // An error opens the section in the same render, before the form moves the focus to its first row.
  if (error !== undefined && !open) setOpen(true);
  const typed = rows.filter((r) => r.value.trim() !== "" || r.label.trim() !== "").length;
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group rounded-md border border-border bg-surface-2 px-3" data-fallback>
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-medium pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <span className="transition-transform group-open:rotate-90 motion-reduce:transition-none">
          <ChevronRightIcon />
        </span>
        {s.functions.fallbackTitle}
        <span className="text-xs font-normal text-muted">{s.functions.fallbackCount(typed)}</span>
      </summary>
      <div className="pb-3">
        <FallbackRows {...props} />
      </div>
    </details>
  );
}

/**
 * The fallback options as rows, like the fields of an object: a value and an optional label each. The value is text for
 * a scalar or a map key, and JSON for an object (`OptionKind`). A bool has a toggle per value instead.
 */
function FallbackRows({ kind, rows, setRows, error }: FallbackProps) {
  const helpId = useId();
  const change = (id: number, patch: Partial<OptionRow>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const nextId = () => Math.max(0, ...rows.map((x) => x.id)) + 1;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" aria-describedby={helpId}>
      {/* The summary above shows the title, so the group's name is for a screen reader. */}
      <legend className="sr-only">{s.functions.fallback}</legend>
      <p id={helpId} className="text-xs leading-5 text-muted">
        {s.functions.fallbackHelp(kind)}
      </p>
      {kind === "bool" && <BoolFallback rows={rows} setRows={setRows} change={change} nextId={nextId} invalid={error !== undefined} />}
      {kind !== "bool" && rows.map((r, i) => (
        <div key={r.id} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
          <input
            aria-label={s.functions.optionValue(i + 1, kind)}
            placeholder={s.functions.valuePlaceholder(kind)}
            aria-invalid={error !== undefined ? true : undefined}
            className={`${CONTROL} ${CONTROL_HEIGHT} font-mono`}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            value={r.value}
            onChange={(e) => change(r.id, { value: e.target.value })}
          />
          <input
            aria-label={s.functions.optionLabel(i + 1)}
            placeholder={s.functions.labelPlaceholder}
            className={`${CONTROL} ${CONTROL_HEIGHT}`}
            autoComplete="off"
            value={r.label}
            onChange={(e) => change(r.id, { label: e.target.value })}
          />
          {/* The last row cannot go: its Remove is hidden (invisible keeps the columns in place). */}
          <Button
            variant="ghost"
            size="icon"
            aria-label={s.functions.removeOption(i + 1)}
            className={rows.length === 1 ? "invisible" : ""}
            onClick={() => setRows(rows.filter((x) => x.id !== r.id))}
          >
            <TrashIcon />
          </Button>
        </div>
      ))}
      {error !== undefined && (
        <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
          {error}
        </p>
      )}
      {kind !== "bool" && (
        <div>
          <Button size="sm" onClick={() => setRows([...rows, { id: nextId(), value: "", label: "" }])}>
            <PlusIcon />
            {s.functions.addOption}
          </Button>
        </div>
      )}
    </fieldset>
  );
}

/**
 * A bool's fallback: a toggle for True and one for False, each with an optional label while it is on. A row exists for
 * each value that is on, True first. The server needs at least one: the build refuses none, as it refuses empty rows.
 */
function BoolFallback({
  rows,
  setRows,
  change,
  nextId,
  invalid,
}: {
  rows: OptionRow[];
  setRows: (rows: OptionRow[]) => void;
  change: (id: number, patch: Partial<OptionRow>) => void;
  nextId: () => number;
  invalid: boolean;
}) {
  const rowOf = (value: boolean) => rows.find((r) => r.value === String(value));
  const toggle = (value: boolean, on: boolean) => {
    const kept = rows.filter((r) => r.value === "true" || r.value === "false").filter((r) => r.value !== String(value));
    const next = on ? [...kept, { id: nextId(), value: String(value), label: "" }] : kept;
    setRows(next.sort((a, b) => (a.value === b.value ? 0 : a.value === "true" ? -1 : 1)));
  };
  return (
    <div className="flex flex-col gap-2">
      {[true, false].map((value, i) => {
        const row = rowOf(value);
        return (
          <div key={String(value)} className="grid grid-cols-[7rem_1fr] items-center gap-3">
            <Switch checked={row !== undefined} onChange={(on) => toggle(value, on)} label={s.functions.boolOption(value)} invalid={invalid && i === 0} />
            {row !== undefined && (
              <input
                aria-label={s.functions.boolOptionLabel(value)}
                placeholder={s.functions.labelPlaceholder}
                className={`${CONTROL} ${CONTROL_HEIGHT}`}
                autoComplete="off"
                value={row.label}
                onChange={(e) => change(row.id, { label: e.target.value })}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * One function of the preference form: its code, its freshness and its test run, and for options the fallback under
 * "If the function fails". A passing test of the options fills an empty fallback. `test` sends the run: to the saved
 * preference in the Edit sheet, or with the typed key in the New sheet. `withHelp` adds what the code gets.
 */
export function FunctionEditor({
  kind,
  form,
  setForm,
  errorAt,
  test,
  withHelp = false,
}: {
  kind: FunctionKind;
  form: PreferenceForm;
  setForm: (update: (f: PreferenceForm) => PreferenceForm) => void;
  errorAt: (field: FormField) => string | undefined;
  test: TestTarget;
  withHelp?: boolean;
}) {
  const source = kind === "options" ? "optionsSource" : "defaultSource";
  const ttl = kind === "options" ? "optionsTtl" : "defaultTtl";
  const set = <K extends keyof PreferenceForm>(name: K, value: PreferenceForm[K]) => setForm((f) => ({ ...f, [name]: value }));
  /** The test result that last filled the fallback, so the result can say so. */
  const [filledBy, setFilledBy] = useState<FunctionTest | undefined>(undefined);
  const fill = (r: FunctionTest) => {
    if (kind !== "options" || !r.ok || !Array.isArray(r.result) || r.result.length === 0) return;
    // `form` is the form when Test was pressed. The update checks the newest form too, so a row typed since stays.
    if (!fallbackEmpty(form.fallback)) return;
    const rows = optionRows(r.result as OptionItem[]);
    setForm((f) => (fallbackEmpty(f.fallback) ? { ...f, fallback: rows } : f));
    setFilledBy(r);
  };
  // The server checks the result against the form's values, not the saved definition. A form with a field error sends nothing.
  const run = useFunctionTest(() => {
    const definition = test.definitionOf(form, kind);
    return definition === undefined ? undefined : test.send({ kind, source: trimSource(form[source]), definition });
  }, fill);
  const optionsOf = optionKind(form);
  const fallback: FallbackLink = {
    kind: optionsOf,
    rows: form.fallback,
    filledBy,
    replace: (r, items) => {
      set("fallback", optionRows(items));
      setFilledBy(r);
    },
  };
  const order = form.element === "object" ? form.fields.map((f) => f.name.trim()) : [];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <CodeEditor
        label={s.functions.codeLabel(kind)}
        help={kind === "options" ? s.functions.codeHelp.options(optionsOf) : s.functions.codeHelp.default}
        error={errorAt(source)}
        value={form[source]}
        onChange={(v) => set(source, v)}
      />
      <Field label={s.functions.ttlLabel(kind)} optional help={s.functions.ttlHelp} error={errorAt(ttl)}>
        <Input inputMode="numeric" autoComplete="off" placeholder="3600" value={form[ttl]} onChange={(e) => set(ttl, e.target.value)} />
      </Field>
      <div className="flex min-w-0 flex-col items-start gap-2">
        <p className="text-xs leading-5 text-muted">{s.functions.testHelp}</p>
        <TestButton kind={kind} test={run} />
        <div className="w-full">
          <TestResult kind={kind} test={run} order={order} {...(kind === "options" ? { fallback } : {})} />
        </div>
      </div>
      {kind === "options" && <FallbackSection kind={optionsOf} rows={form.fallback} setRows={(rows) => set("fallback", rows)} error={errorAt("fallback")} />}
      {withHelp && <FunctionHelp />}
    </div>
  );
}

/** What the code gets, where its env names and hosts come from, and its limits: closed until the admin opens it. */
function FunctionHelp() {
  return (
    <details className="group rounded-md border border-border bg-surface-2 px-3">
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-medium pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <span className="transition-transform group-open:rotate-90 motion-reduce:transition-none">
          <ChevronRightIcon />
        </span>
        {s.functions.helpTitle}
      </summary>
      <div className="flex flex-col gap-3 pb-3 text-xs leading-5">
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {s.functions.context.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
        <p>{s.functions.settingsNote}</p>
        <p className="font-medium">{s.functions.limitsTitle}</p>
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {s.functions.limits.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
    </details>
  );
}

// ---- The preference page ----

/** How a function stands for reads: fresh, stale, no result yet, or its last run failed. */
function stateOf(status: FunctionStatus): { label: string; tone: BadgeTone } {
  if (status.error !== null) return { label: s.functions.state.failed, tone: "danger" };
  if (status.source === "fallback") return { label: s.functions.state.fallback, tone: "neutral" };
  if (status.stale) return { label: s.functions.state.stale, tone: "warning" };
  return { label: s.functions.state.fresh, tone: "success" };
}

/**
 * The functions of the current version: for each one its state, its last run and error, the options on offer, its
 * code, Refresh now (a published preference) and Test (a person who signed in, or an admin token with the functions
 * scope). `canRun` is false for an admin token without the scope.
 */
export function FunctionsCard({
  projectKey,
  detail: d,
  options,
  readOnly,
  canRun,
  onChanged,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  options: OfferedOptions | undefined;
  readOnly: boolean;
  canRun: boolean;
  onChanged: () => void;
}) {
  const kinds = KINDS.filter((k) => d.definition.functions?.[k] !== undefined);
  return (
    <Card title={s.functions.cardTitle} intro={s.functions.intro}>
      {kinds.map((kind) => (
        <FunctionBlock key={kind} kind={kind} projectKey={projectKey} detail={d} options={kind === "options" ? options : undefined} readOnly={readOnly} canRun={canRun} onChanged={onChanged} />
      ))}
    </Card>
  );
}

function FunctionBlock({
  kind,
  projectKey,
  detail: d,
  options,
  readOnly,
  canRun,
  onChanged,
}: {
  kind: FunctionKind;
  projectKey: string;
  detail: PreferenceDetail;
  options: OfferedOptions | undefined;
  readOnly: boolean;
  canRun: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<ApiError | undefined>(undefined);
  const source = d.definition.functions?.[kind]?.source ?? "";
  const status = d.functions?.[kind];
  // Source saved before the server trimmed it can still have blank lines at its ends.
  const test = useFunctionTest(canRun ? () => admin.testFunction(projectKey, d.segment, d.key, { kind, source: trimSource(source) }) : undefined);
  // Only a served preference has a published function that a refresh runs (404 function_not_found otherwise).
  const served = d.state === "public" || d.state === "deprecated";
  const refresh = async () => {
    setRefreshing(true);
    setRefreshError(undefined);
    try {
      const done = await admin.refreshFunction(projectKey, d.segment, d.key, kind);
      // A toast says that something worked. A failed run shows here, with its code and hint.
      const code = done.error?.code ?? "";
      if (done.ok) toast(s.functions.refreshed(kind));
      else setRefreshError(new ApiError(422, code, s.functions.refreshFailed(code), s.functions.runHints[code]));
      onChanged();
    } catch (err) {
      setRefreshError(toApiError(err));
    } finally {
      setRefreshing(false);
    }
  };
  const state = status === undefined ? undefined : stateOf(status);
  return (
    <section className="flex min-w-0 flex-col gap-3 border-t border-border pt-4 first-of-type:border-t-0 first-of-type:pt-0" aria-label={s.functions.kinds[kind]}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {s.functions.kinds[kind]}
          {state !== undefined && <Badge tone={state.tone}>{state.label}</Badge>}
        </h3>
        <div className="flex flex-wrap gap-2">
          {served && !readOnly && (
            <Button size="sm" aria-label={s.functions.refreshLabel(kind)} busy={refreshing} onClick={() => void refresh()}>
              {s.functions.refresh}
            </Button>
          )}
          {canRun && !readOnly && <TestButton kind={kind} test={test} />}
        </div>
      </div>
      {status !== undefined && (
        <ul className="flex flex-col gap-1 text-sm leading-6">
          <li>{status.fetchedAt !== null ? <Time at={status.fetchedAt} text={s.functions.resultMade} /> : served ? s.functions.noResult : s.functions.draftNoRun}</li>
          {status.lastRunAt !== null && (
            <li className="text-muted">
              <Time at={status.lastRunAt} text={s.functions.lastRun} />
              {s.functions.lastRunTook(status.durationMs ?? 0)}
            </li>
          )}
          {status.error !== null && <li className="text-danger-soft-fg">{s.functions.lastError(status.error, status.errorCount)}</li>}
          <li className="text-muted">{s.functions.freshFor(status.ttlSeconds)}</li>
          <li className="text-muted">
            {s.functions.codeHash}{" "}
            <code className="font-mono text-fg" title={status.sourceHash}>
              {s.functions.codeHashValue(status.sourceHash)}
            </code>
          </li>
        </ul>
      )}
      {refreshError !== undefined && <ErrorText error={refreshError} />}
      {options !== undefined && (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm leading-5 font-medium">{s.functions.onOffer}</p>
          <p className="text-xs leading-5 text-muted">
            {s.values.optionsFrom[options.source]}
            {options.stale ? ` ${s.values.optionsStale}` : ""}
          </p>
          {options.items.length > 0 ? <OptionChips items={options.items} order={fieldOrder(d.definition)} /> : <p className="text-sm text-muted">{s.functions.noOptions}</p>}
        </div>
      )}
      <CodeView code={source} label={s.functions.codeLabel(kind)} />
      <TestResult kind={kind} test={test} order={fieldOrder(d.definition)} />
    </section>
  );
}
