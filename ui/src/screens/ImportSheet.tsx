import { useEffect, useId, useRef, useState, type ChangeEvent, type ReactElement, type RefObject } from "react";
import { admin, sentence, toApiError, type ApiError, type Plan, type PlanAction, type PlanItem, type PlanOptions } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { Checkbox } from "../components/Checkbox.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ClassBadge } from "../components/Diff.js";
import { ErrorText } from "../components/ErrorState.js";
import { Field, Textarea } from "../components/Field.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { useToast } from "../components/Toast.js";
import { s } from "../strings.js";
import { STATE_TONE } from "./PreferencesTab.js";

/** The plan's groups, in the order they are shown: what cannot apply first, what does not change last. */
const GROUPS: PlanAction[] = ["refused", "create", "revise", "move", "rename", "retire", "unchanged"];

/** What a plan was made from. Apply sends the same file and options, with the plan's hash. */
interface Planned {
  project: string;
  definition: unknown;
  options: PlanOptions;
  plan: Plan;
}

/**
 * Imports a definition file: pick or paste it, plan it (the server says what each item would do), then apply exactly
 * that plan. With `projectKey` the file is for that project. Without it (the projects screen) the file names its
 * project, and the sheet offers to create it.
 */
export function ImportSheet({ projectKey, trigger, onApplied }: { projectKey?: string; trigger: ReactElement; onApplied: (project: string) => void }) {
  const toast = useToast();
  const fileId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [prune, setPrune] = useState(false);
  const [createProject, setCreateProject] = useState(projectKey === undefined);
  const [planned, setPlanned] = useState<Planned | undefined>(undefined);
  const [stale, setStale] = useState<ApiError | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [clientError, setClientError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  // A plan holds for the file and the options it was made with. Any change asks for a new plan.
  const reset = () => {
    setPlanned(undefined);
    setStale(undefined);
    setError(undefined);
    setClientError(undefined);
  };
  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setText("");
      setPrune(false);
      setCreateProject(projectKey === undefined);
      reset();
    }
  };

  const pickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file === undefined) return;
    reset();
    setText(await file.text());
  };

  const plan = async (force: boolean) => {
    reset();
    if (text.trim() === "") return setClientError(s.importer.empty);
    let definition: unknown;
    try {
      definition = JSON.parse(text) as unknown;
    } catch {
      return setClientError(s.importer.invalidJson);
    }
    const named = typeof definition === "object" && definition !== null ? (definition as { project?: unknown }).project : undefined;
    const project = projectKey ?? (typeof named === "string" && named !== "" ? named : undefined);
    if (project === undefined) return setClientError(s.importer.noProject);
    const options: PlanOptions = { prune, ...(force ? { force: true } : {}), ...(projectKey === undefined && createProject ? { createProject: true } : {}) };
    setBusy(true);
    try {
      setPlanned({ project, definition, options, plan: await admin.planDefinition(project, definition, options) });
    } catch (err) {
      const e = toApiError(err);
      if (e.code === "stale_definition") setStale(e);
      else setError(e);
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (planned === undefined) return;
    const done = await admin.applyDefinition(planned.project, planned.definition, planned.options, planned.plan.plan_hash);
    setOpen(false);
    toast(s.importer.applied(done.summary.changes));
    onApplied(planned.project);
  };

  const p = planned?.plan;
  const canApply = p !== undefined && p.summary.applicable;
  // A plan or a refusal appears below the form: scroll it to the top of the sheet. A plan also takes focus, so a
  // screen reader reads its heading.
  const results = useRef<HTMLDivElement>(null);
  const planHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (p === undefined && stale === undefined && error === undefined) return;
    results.current?.scrollIntoView?.({ block: "start" });
    planHeading.current?.focus({ preventScroll: true });
  }, [p, stale, error]);

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={projectKey === undefined ? s.importer.titleNew : s.importer.title} description={s.importer.description}>
      <div className="flex min-h-0 flex-1 flex-col">
        <SheetBody>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={fileId} className="text-sm font-medium">
              {s.importer.file}
            </label>
            <input
              id={fileId}
              type="file"
              accept=".json,application/json"
              onChange={(e) => void pickFile(e)}
              className="block w-full min-w-0 text-sm text-muted file:mr-3 file:h-9 file:rounded-md file:border file:border-border-strong file:bg-surface file:px-3 file:text-sm file:font-medium file:text-fg pointer-coarse:file:h-11"
            />
            <span className="text-xs leading-5 text-muted">{s.importer.fileHelp}</span>
          </div>
          <Field label={s.importer.paste} help={s.importer.pasteHelp} error={clientError}>
            <Textarea
              rows={8}
              className="font-mono text-xs sm:text-xs"
              autoCapitalize="none"
              spellCheck={false}
              value={text}
              onChange={(e) => {
                reset();
                setText(e.target.value);
              }}
            />
          </Field>
          <fieldset className="flex flex-col gap-1 rounded-lg border border-border p-3">
            <legend className="px-1 text-sm font-medium">{s.importer.options}</legend>
            {projectKey === undefined && (
              <Checkbox
                checked={createProject}
                onChange={(v) => {
                  reset();
                  setCreateProject(v);
                }}
                label={s.importer.createProject}
                help={s.importer.createProjectHelp}
              />
            )}
            <Checkbox
              checked={prune}
              onChange={(v) => {
                reset();
                setPrune(v);
              }}
              label={s.importer.prune}
              help={s.importer.pruneHelp}
            />
          </fieldset>
          <div>
            <Button busy={busy} onClick={() => void plan(false)}>
              {p === undefined ? s.importer.plan : s.importer.planAgain}
            </Button>
          </div>
          <div ref={results} className="flex scroll-mt-2 flex-col gap-5 empty:hidden">
            {stale !== undefined && (
              <Banner
                tone="warning"
                title={s.importer.staleTitle}
                alert
                action={
                  <Button size="sm" onClick={() => void plan(true)}>
                    {s.importer.staleAction}
                  </Button>
                }
              >
                <p>{stale.message}</p>
                {stale.hint !== undefined && stale.hint !== "" && <p>{stale.hint}</p>}
                <p className="font-mono text-xs">{s.errors.codeLine(stale.code, stale.key)}</p>
              </Banner>
            )}
            {error !== undefined && <ErrorText error={error} />}
            {p !== undefined && <PlanView plan={p} headingRef={planHeading} />}
          </div>
        </SheetBody>
        {/* Apply shows only once a plan can apply: until then the action cannot run. A refused plan says why above. */}
        <SheetFooter>
          <SheetCancel />
          {canApply && (
            <ConfirmDialog
              trigger={<Button variant="primary">{s.importer.apply}</Button>}
              title={p.summary.changes === 0 ? s.importer.applyNothingTitle(p.project) : s.importer.applyTitle(p.summary.changes, p.project)}
              body={p.summary.changes === 0 ? s.importer.applyNothingBody : s.importer.applyBody}
              confirmLabel={s.importer.apply}
              onConfirm={apply}
            />
          )}
        </SheetFooter>
      </div>
    </Sheet>
  );
}

/** The plan as a list, grouped by action, with its summary. */
function PlanView({ plan, headingRef }: { plan: Plan; headingRef: RefObject<HTMLHeadingElement | null> }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id={id} ref={headingRef} tabIndex={-1} className="scroll-mt-4 text-base font-semibold outline-none">
          {s.importer.summaryTitle}
        </h3>
        <p className="text-sm text-muted">{s.importer.summaryVersion(plan.definition_version)}</p>
        <ul className="flex flex-wrap gap-1.5 pt-1" aria-label={s.importer.summaryTitle}>
          {GROUPS.filter((g) => plan.summary[g] > 0).map((g) => (
            <li key={g}>
              <Badge tone={g === "refused" ? "danger" : g === "unchanged" ? "neutral" : "accent"}>{`${s.importer.groups[g]} ${plan.summary[g]}`}</Badge>
            </li>
          ))}
        </ul>
      </div>
      {plan.force && <Banner tone="warning" title={s.importer.forced} />}
      {!plan.summary.applicable && <Banner tone="danger" title={s.importer.applyBlocked} />}
      {GROUPS.map((g) => {
        const items = plan.items.filter((item) => item.action === g);
        if (items.length === 0) return null;
        return (
          <details key={g} open={g !== "unchanged"} className="group rounded-md border border-border">
            <summary className="flex min-h-9 cursor-pointer items-center justify-between gap-2 px-3 text-sm font-medium select-none pointer-coarse:min-h-11">
              <span>{s.importer.groups[g]}</span>
              <span className="text-muted">{items.length}</span>
            </summary>
            <ul className="divide-y divide-border border-t border-border">
              {items.map((item, n) => (
                <PlanRow key={n} item={item} />
              ))}
            </ul>
          </details>
        );
      })}
    </section>
  );
}

function itemName(item: PlanItem): string {
  if (item.target === "project") return s.importer.projectItem(item.segment ?? item.key ?? "");
  if (item.target === "segment") return s.importer.segmentItem(item.segment ?? "");
  return `${item.segment ?? ""}/${item.key ?? ""}`;
}

function PlanRow({ item }: { item: PlanItem }) {
  return (
    <li className="flex flex-col gap-1 px-3 py-2 text-sm leading-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono break-all">{itemName(item)}</span>
        {item.class !== undefined && <ClassBadge value={item.class} />}
        {item.draft === true && <Badge tone={STATE_TONE.draft}>{s.preferences.state.draft}</Badge>}
        {item.action === "create" && item.state !== undefined && <Badge tone={STATE_TONE[item.state]}>{s.preferences.state[item.state]}</Badge>}
        {item.action === "create" && item.target === "segment" && item.scope !== undefined && (
          <Badge tone="accent">{item.scope === "user" ? s.preferences.scopeUser : s.preferences.scopeProject}</Badge>
        )}
        {item.action === "refused" && item.code !== undefined && <Badge tone="danger" mono>{item.code}</Badge>}
      </div>
      {item.action === "move" && item.from !== undefined && item.to !== undefined && (
        <p className="text-muted">{s.importer.moveSteps(s.preferences.state[item.from], s.preferences.state[item.to], (item.steps ?? []).join(", "))}</p>
      )}
      {item.action === "retire" && item.steps !== undefined && <p className="text-muted">{item.steps.join(", ")}</p>}
      {item.renamedFrom !== undefined && <p className="text-muted">{s.importer.renamedFrom(item.renamedFrom)}</p>}
      {item.reasons !== undefined && item.reasons.length > 0 && (
        <ul className="list-disc pl-5 text-muted">
          {item.reasons.map((r) => (
            <li key={r} className="break-words">
              {r}
            </li>
          ))}
        </ul>
      )}
      {item.impact?.stored !== undefined && <p className="text-muted">{s.importer.impact(item.impact.stored.users + item.impact.stored.project, item.impact.failing ?? 0)}</p>}
      {item.converters !== undefined && item.converters.length > 0 && <p className="text-muted">{s.importer.converters(item.converters.join(", "))}</p>}
      {item.action === "refused" && (
        <div className="flex flex-col gap-0.5 text-danger-soft-fg">
          {item.error !== undefined && <p className="break-words">{sentence(item.key !== undefined && item.error.startsWith(`${item.key}: `) ? item.error.slice(item.key.length + 2) : item.error)}</p>}
          {item.expected !== undefined && <p className="break-words">{s.errors.expected(item.expected)}</p>}
          {item.hint !== undefined && <p className="break-words">{sentence(item.hint)}</p>}
        </div>
      )}
      {item.note !== undefined && <p className="text-muted">{item.note}</p>}
    </li>
  );
}
