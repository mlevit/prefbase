import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { admin, useGet, type AuditEntry, type AuditPage, type ProjectInfo } from "../api.js";
import { Button } from "../components/Button.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState } from "../components/ErrorState.js";
import { Field, Input, Select } from "../components/Field.js";
import { ChevronRightIcon, RefreshIcon } from "../components/icons.js";
import { Pager } from "../components/Pager.js";
import { Skeleton, Spinner } from "../components/Spinner.js";
import { Table } from "../components/Table.js";
import { Time } from "../components/Time.js";
import { actorLabel, auditContext, auditText } from "../format.js";
import { navigate, useLocation } from "../router.js";
import { s } from "../strings.js";

const LIMIT = 50;
/** How long typing pauses before a text filter applies, so a request does not go out for each key. */
export const FILTER_DELAY_MS = 400;
/** From lg: Time, Action, Actor, Context. The sentence of each row is a second line under the last three. */
const COLUMNS = "lg:grid-cols-[6.5rem_minmax(0,17rem)_minmax(0,13rem)_minmax(0,1fr)]";

/** The filters and the page, as the address's query string holds them. An empty filter is left out of the address. */
interface Filters {
  project: string;
  action: string;
  actor: string;
  offset: number;
}

function readFilters(search: string): Filters {
  const q = new URLSearchParams(search);
  const offset = Math.floor(Number(q.get("offset") ?? 0));
  return { project: q.get("project") ?? "", action: q.get("action") ?? "", actor: q.get("actor") ?? "", offset: Number.isFinite(offset) && offset > 0 ? offset : 0 };
}

function searchOf(f: Filters): string {
  const q = new URLSearchParams();
  for (const name of ["project", "action", "actor"] as const) if (f[name] !== "") q.set(name, f[name]);
  if (f.offset > 0) q.set("offset", String(f.offset));
  const text = q.toString();
  return text === "" ? "" : `?${text}`;
}

/** The project's audit log, newest first, with the Action and Actor filters. */
export function AuditTab({ projectKey }: { projectKey: string }) {
  return (
    <>
      <p className="text-sm leading-6 text-muted">{s.audit.intro}</p>
      <AuditLog projectKey={projectKey} label={s.project.tabs.audit} emptyTitle={s.audit.emptyTitle} emptyBody={s.audit.emptyBody} />
    </>
  );
}

/**
 * The audit log with its filters, the table and the pager. With `projectKey` it is that project's log (the Audit tab),
 * without one the whole log with a Project filter (the Audit page). The filters live in the address: Enter or a pause
 * in typing applies a text filter in place, and a project, a page or Clear filters adds a history entry for Back.
 */
export function AuditLog({
  projectKey,
  label,
  emptyTitle,
  emptyBody,
  emptyAction,
}: {
  projectKey?: string;
  label: string;
  emptyTitle: string;
  emptyBody: string;
  emptyAction?: ReactNode;
}) {
  const location = useLocation();
  const cut = location.indexOf("?");
  const pathname = cut < 0 ? location : location.slice(0, cut);
  const all = projectKey === undefined;
  const applied = readFilters(cut < 0 ? "" : location.slice(cut + 1));
  if (!all) applied.project = "";
  const query = { offset: applied.offset, limit: LIMIT, action: applied.action, actor: applied.actor };
  const page = useGet<AuditPage>(all ? admin.auditLogPath({ ...query, project: applied.project }) : admin.auditPath(projectKey, query));

  const [action, setAction] = useState(applied.action);
  const [actor, setActor] = useState(applied.actor);
  // Back, Forward and Clear filters change the address: the text boxes follow it. A box whose text differs only by
  // spaces at its ends keeps them, so a pause after a space does not eat it.
  const [shown, setShown] = useState({ action: applied.action, actor: applied.actor });
  if (shown.action !== applied.action || shown.actor !== applied.actor) {
    setShown({ action: applied.action, actor: applied.actor });
    if (action.trim() !== applied.action) setAction(applied.action);
    if (actor.trim() !== applied.actor) setActor(applied.actor);
  }

  const go = (next: Partial<Filters>, replace = false) => navigate(`${pathname}${searchOf({ ...applied, offset: 0, ...next })}`, { replace });
  const typed = { action: action.trim(), actor: actor.trim() };
  const applyTyped = useEffectEvent(() => go(typed, true));
  useEffect(() => {
    if (typed.action === applied.action && typed.actor === applied.actor) return;
    const timer = setTimeout(applyTyped, FILTER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed.action, typed.actor, applied.action, applied.actor]);

  // Refresh is the form's submit button, so Enter in a text box submits (a form with two text boxes and no submit
  // button ignores Enter). A changed text applies, and the new address loads. Otherwise the page loads again.
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (typed.action !== applied.action || typed.actor !== applied.actor) go(typed, true);
    else page.reload();
  };
  // Clear filters hides itself, so focus moves to the first filter instead of the page's body.
  const firstBox = useRef<HTMLInputElement>(null);
  const clear = () => {
    setAction("");
    setActor("");
    go({ project: "", action: "", actor: "" });
    firstBox.current?.focus();
  };
  const filtered = applied.project !== "" || applied.action !== "" || applied.actor !== "";
  const clearButton = <Button onClick={clear}>{s.audit.clearFilters}</Button>;
  // An error or an empty page offers Clear filters itself, so the bar above does not repeat it.
  const stateOffersClear = page.error !== undefined || page.data?.entries.length === 0;

  return (
    <>
      <form role="search" aria-label={s.audit.filters} onSubmit={submit} className="flex flex-col gap-3">
        <div className={`grid gap-3 ${all ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-2"}`}>
          <FilterCard>
            <Field label={s.audit.action}>
              <Input
                ref={firstBox}
                className="font-mono"
                type="search"
                enterKeyHint="search"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder={s.audit.actionPlaceholder}
                value={action}
                onChange={(e) => setAction(e.target.value)}
              />
            </Field>
          </FilterCard>
          {all && (
            <FilterCard>
              <ProjectFilter value={applied.project} onChange={(project) => go({ ...typed, project })} />
            </FilterCard>
          )}
          <FilterCard className={all ? "sm:col-span-2 lg:col-span-1" : ""}>
            <Field label={s.audit.actor}>
              <Input
                type="search"
                enterKeyHint="search"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder={s.audit.actorPlaceholder}
                value={actor}
                onChange={(e) => setActor(e.target.value)}
              />
            </Field>
          </FilterCard>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit">
            {page.loading ? <Spinner size="sm" /> : <RefreshIcon />}
            {s.audit.refresh}
          </Button>
          {filtered && !stateOffersClear && (
            <Button variant="ghost" onClick={clear}>
              {s.audit.clearFilters}
            </Button>
          )}
        </div>
      </form>
      {page.error !== undefined ? (
        <div className="flex flex-col items-start gap-3">
          <ErrorState error={page.error} onRetry={page.reload} />
          {filtered && clearButton}
        </div>
      ) : page.data === undefined ? (
        <Skeleton rows={5} />
      ) : page.data.entries.length === 0 ? (
        filtered || applied.offset > 0 ? (
          <EmptyState title={s.audit.noMatchTitle} body={s.audit.noMatchBody} action={clearButton} />
        ) : (
          <EmptyState title={emptyTitle} body={emptyBody} action={emptyAction} />
        )
      ) : (
        <div className={`flex flex-col gap-3 ${page.loading ? "opacity-60" : ""}`} aria-busy={page.loading}>
          <Table label={label} columns={COLUMNS} headers={[s.audit.time, s.audit.action, s.audit.actorColumn, s.audit.context]}>
            {page.data.entries.map((e) => (
              <AuditRow key={e.id} entry={e} withProject={all} />
            ))}
          </Table>
          <Pager offset={applied.offset} count={page.data.entries.length} next={page.data.next} limit={LIMIT} onChange={(offset) => go({ offset })} />
        </div>
      )}
    </>
  );
}

function FilterCard({ className = "", children }: { className?: string; children: ReactNode }) {
  return <div className={`min-w-0 rounded-lg border border-border bg-surface p-3 ${className}`}>{children}</div>;
}

/** All projects, the rows with no project, or one project. A key that is no longer listed (a shared link) stays. */
function ProjectFilter({ value, onChange }: { value: string; onChange: (project: string) => void }) {
  const projects = useGet<ProjectInfo[]>(admin.projectsPath);
  // "none" means the rows with no project, so a project with that key cannot be picked here. Its own Audit tab shows it.
  const keys = (projects.data ?? []).map((p) => p.key).filter((k) => k !== "none");
  return (
    <Field label={s.audit.project}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{s.audit.allProjects}</option>
        <option value="none">{s.audit.noProject}</option>
        {value !== "" && value !== "none" && !keys.includes(value) && <option value={value}>{value}</option>}
        {keys.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/**
 * One audit row. From lg its first line is the four columns and the sentence sits under the last three. Below lg it
 * is a card: the time and the action, then the actor and the context with their labels, then the sentence. A row
 * with a stored before or after can show it: a definition, a token's name, a project-scope segment's values, or the
 * keys a user's write named. The server never stores a user's value there.
 */
function AuditRow({ entry, withProject }: { entry: AuditEntry; withProject: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const context = auditContext(entry, withProject);
  const stored = entry.before !== null || entry.after !== null;
  return (
    <li className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 lg:grid lg:gap-x-4 lg:gap-y-1 ${COLUMNS}`}>
      <span className="shrink-0 text-sm leading-5 whitespace-nowrap text-muted">
        <span className="sr-only">{s.audit.time} </span>
        <Time at={entry.createdAt} />
      </span>
      <span className="flex max-w-full min-w-0">
        <span className="sr-only">{s.audit.action} </span>
        <code title={entry.action} className="truncate rounded bg-accent-soft px-1.5 font-mono text-xs leading-5 text-accent-soft-fg">
          {entry.action}
        </code>
      </span>
      <div className="flex w-full flex-wrap gap-x-4 gap-y-1 text-xs leading-5 text-muted lg:contents lg:text-sm">
        <div className="min-w-0 wrap-anywhere" title={entry.actor}>
          <span className="lg:sr-only">{s.audit.actorColumn} </span>
          <span className="text-fg">{actorLabel(entry.actor, entry.actorName)}</span>
        </div>
        <div className="min-w-0 wrap-anywhere" title={context === "" ? undefined : context}>
          {context !== "" && (
            <>
              <span className="lg:sr-only">{s.audit.context} </span>
              <span className="font-mono wrap-anywhere lg:text-xs">{context}</span>
            </>
          )}
        </div>
      </div>
      <div className="flex w-full min-w-0 flex-col items-start gap-1 lg:col-span-3 lg:col-start-2">
        <p className="text-sm leading-6 break-words">{auditText(entry)}</p>
        {stored && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => setOpen(!open)}
            className="-ml-1 inline-flex min-h-8 items-center gap-1 rounded-md px-1 text-xs font-medium text-muted transition-colors hover:text-fg motion-reduce:transition-none pointer-coarse:min-h-11"
          >
            <span className={`transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}>
              <ChevronRightIcon />
            </span>
            {open ? s.audit.hideChange : s.audit.showChange}
          </button>
        )}
        {stored && open && <StoredChange id={id} entry={entry} />}
      </div>
    </li>
  );
}

/** The row's stored before and after, as the server keeps them. */
function StoredChange({ id, entry }: { id: string; entry: AuditEntry }) {
  const parts = (
    [
      [s.audit.before, entry.before],
      [s.audit.after, entry.after],
    ] as const
  ).filter(([, v]) => v !== null);
  return (
    <div id={id} data-audit-change className={`grid w-full gap-2 pb-1 ${parts.length > 1 ? "sm:grid-cols-2" : ""}`}>
      {parts.map(([name, v]) => (
        <div key={name} className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-muted">{name}</span>
          <pre className="rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap text-fg wrap-anywhere">
            {JSON.stringify(v, null, 2)}
          </pre>
        </div>
      ))}
    </div>
  );
}
