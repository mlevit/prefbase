import { lazy, Suspense, useId, useRef, useState, type ReactNode } from "react";
import {
  admin,
  mayPublishFunctions,
  toApiError,
  useGet,
  type Definitions,
  type MigrationRun,
  type OfferedOptions,
  type PendingRevision,
  type PreferenceDefinition,
  type PreferenceDetail,
  type ProjectInfo,
  type SegmentValues,
  type ValuesWrite,
  type VersionInfo,
} from "../api.js";
import { Badge } from "../components/Badge.js";
import { FunctionPill } from "../components/FunctionPill.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { CodeView } from "../components/Code.js";
import { ConfirmDialog, TypedConfirmDialog } from "../components/ConfirmDialog.js";
import { ClassBadge, DiffList } from "../components/Diff.js";
import { ErrorState } from "../components/ErrorState.js";
import { PlainSelect } from "../components/Field.js";
import { Key } from "../components/Key.js";
import { Breadcrumb, PageHeader } from "../components/Layout.js";
import { PageSpinner, Skeleton } from "../components/Spinner.js";
import { Time } from "../components/Time.js";
import { useToast } from "../components/Toast.js";
import { isJsonBlock, JsonBlock, ValueView } from "../components/Value.js";
import { ChevronRightIcon } from "../components/icons.js";
import { diffDefinitions, holdsFunction } from "../definition.js";
import { actorLabel, dateLabel, typeLabel } from "../format.js";
import { Link, navigate, preferencePath, projectPath } from "../router.js";
import { useMe } from "../session.js";
import { s } from "../strings.js";
import { STATE_TONE } from "./PreferencesTab.js";
import { DeprecateSheet, RenamePreferenceSheet } from "./LifecycleSheets.js";
import { ForwardNote, MigrateSheet, MigrationsCard, replaceCandidates, ReplaceSheet } from "./Migrations.js";
import { EditPreferenceSheet } from "./PreferenceSheets.js";
import { slotOf, useInlineEdit, ValueEditor, ValueSummary } from "./ValueEditor.js";

const FunctionsCard = lazy(() => import("./Functions.js").then((m) => ({ default: m.FunctionsCard })));

const DAY_MS = 86_400_000;
/** A retired preference can be restored for this many days (the server's RESTORE_WINDOW_DAYS). */
const RESTORE_WINDOW_DAYS = 90;

/** Whether a preference retired at `retiredAt` can still be restored. */
function restoreWindowOpen(retiredAt: number, now = Date.now()): boolean {
  return now - retiredAt <= RESTORE_WINDOW_DAYS * DAY_MS;
}

/**
 * One preference: its definition and state, the pending revision with its class and impact, the version history,
 * the old keys and the usage. The actions are the moves its state allows, and nothing else.
 */
export function PreferenceScreen({ projectKey, segment, pref }: { projectKey: string; segment: string; pref: string }) {
  const me = useMe();
  const project = useGet<ProjectInfo>(admin.projectPath(projectKey));
  const detail = useGet<PreferenceDetail>(admin.preferencePath(projectKey, segment, pref));
  const definitions = useGet<Definitions>(admin.definitionsPath(projectKey));
  // The migration and replace runs: the undo, and whether a deprecated preference forwards its writes.
  const runs = useGet<{ migrations: MigrationRun[] }>(admin.migrationsPath(projectKey, segment, pref));

  const reloadAll = () => {
    project.reload();
    detail.reload();
    definitions.reload();
  };
  const error = detail.error ?? project.error ?? definitions.error;
  if (error !== undefined) {
    const missing = error.status === 404;
    return (
      <>
        <title>{`${pref} · ${s.app.name}`}</title>
        <PageHeader title={<span className="font-mono">{pref}</span>} eyebrow={<Trail projectKey={projectKey} projectName={project.data?.name ?? projectKey} />} />
        <ErrorState error={error} {...(missing ? {} : { onRetry: reloadAll })} />
      </>
    );
  }
  if (detail.data === undefined || project.data === undefined || definitions.data === undefined) return <PageSpinner />;

  const d = detail.data;
  const segmentRetired = definitions.data.segments.find((x) => x.key === d.segment)?.state === "retired";
  const readOnly = project.data.state === "retired" || segmentRetired;
  const refresh = () => {
    detail.reload();
    definitions.reload();
    runs.reload();
  };
  const options = definitions.data.preferences.find((p) => p.segment === d.segment && p.key === d.key)?.options;
  // Function code runs on the server with the network and the env, so only a person who signed in, or an admin token
  // with the functions scope, may publish, restore, change or test it. Another admin token gets 403 from the server:
  // the page hides those actions instead.
  const tokenUser = !mayPublishFunctions(me);
  const tokenLocked = tokenUser && (holdsFunction(d.definition) || holdsFunction(d.pending?.definition));

  return (
    <>
      <title>{`${d.key} · ${project.data.name} · ${s.app.name}`}</title>
      <PageHeader
        eyebrow={<Trail projectKey={projectKey} projectName={project.data.name} />}
        title={
          <span className="font-mono wrap-anywhere">
            <Key>{d.key}</Key>
          </span>
        }
        intro={
          <div className="flex flex-wrap items-center gap-2">
            <Badge mono>{d.segment}</Badge>
            <Badge mono>{typeLabel(d.definition)}</Badge>
            <FunctionPill def={d.definition} />
            <Badge tone={STATE_TONE[d.state]}>{s.preferences.state[d.state]}</Badge>
            <span className="text-xs text-muted">{s.detail.version(d.version)}</span>
          </div>
        }
        actions={readOnly ? undefined : <Actions projectKey={projectKey} detail={d} definitions={definitions.data} tokenLocked={tokenLocked} onChanged={refresh} />}
      />

      {readOnly && d.state !== "retired" && <Banner title={project.data.state === "retired" ? s.project.retiredTitle : s.segments.retired}>{s.detail.readOnly}</Banner>}
      {tokenLocked && !readOnly && <p className="text-sm leading-6 text-muted">{s.functions.tokenLocked}</p>}
      <StateBanner detail={d} projectKey={projectKey} readOnly={readOnly} forward={<ForwardNote detail={d} runs={runs.data?.migrations} definitions={definitions.data} />} />
      {d.pending !== null && (
        <PendingCard projectKey={projectKey} detail={d} pending={d.pending} readOnly={readOnly} tokenLocked={tokenLocked} tokenUser={tokenUser} onChanged={refresh} />
      )}
      {(d.state === "public" || d.state === "deprecated") &&
        (d.scope === "project" ? (
          // New options (a run, or a new version) can change whether the stored value is on offer: read it again.
          <ValueCard key={`${d.version}:${options?.fetchedAt ?? ""}`} projectKey={projectKey} detail={d} options={options} readOnly={readOnly} />
        ) : (
          <Card
            title={s.values.card}
            intro={
              <p>
                {s.values.perUser}{" "}
                <Link to={projectPath(projectKey, "users")} className="font-medium text-fg underline underline-offset-2 hover:decoration-2">
                  {s.values.perUserLink}
                </Link>
                .
              </p>
            }
          />
        ))}
      <MigrationsCard
        projectKey={projectKey}
        detail={d}
        runs={runs.data?.migrations}
        error={runs.error}
        onRetry={runs.reload}
        readOnly={readOnly}
        tokenUser={tokenUser}
        onChanged={refresh}
      />

      {holdsFunction(d.definition) && (
        <Suspense fallback={<Skeleton rows={2} />}>
          <FunctionsCard projectKey={projectKey} detail={d} options={options} readOnly={readOnly} canRun={mayPublishFunctions(me)} onChanged={refresh} />
        </Suspense>
      )}
      <Card title={d.state === "draft" ? s.detail.draftDefinition : s.detail.definition}>
        <DefinitionView definition={d.definition} />
      </Card>
      <VersionsCard versions={d.versions} />
      <AliasesCard projectKey={projectKey} detail={d} readOnly={readOnly} onChanged={refresh} />
      <UsageCard usage={d.usage} />
    </>
  );
}

function Trail({ projectKey, projectName }: { projectKey: string; projectName: string }) {
  return (
    <Breadcrumb
      trail={[
        { label: s.project.breadcrumb, to: "/" },
        { label: projectName, to: projectPath(projectKey) },
      ]}
    />
  );
}

/** The buttons of the moves the preference's state allows. A move the state does not allow is not shown. */
function Actions({
  projectKey,
  detail: d,
  definitions,
  tokenLocked,
  onChanged,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  definitions: Definitions | undefined;
  /** An admin token and function code: no publish, edit or restore (the page says why). */
  tokenLocked: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const move = async (to: "public" | "deprecated" | "retired", done: string) => {
    await admin.move(projectKey, d.segment, d.key, { to });
    toast(done);
    onChanged();
  };
  const publishDraft = async () => {
    await admin.publish(projectKey, d.segment, d.key);
    toast(s.preferences.published(d.key));
    onChanged();
  };
  // A draft changes in place. A published preference changes through a pending revision, one at a time.
  const editable = (d.state === "draft" || ((d.state === "public" || d.state === "deprecated") && d.pending === null)) && !tokenLocked;
  const discardDraft = async () => {
    try {
      await admin.discardDraft(projectKey, d.segment, d.key, d.key);
      toast(s.detail.draftDiscarded(d.key));
    } catch (err) {
      if (toApiError(err).status !== 404) throw err;
      toast(s.detail.draftDiscardedElsewhere(d.key));
    }
    navigate(projectPath(projectKey, "preferences"), { replace: true });
  };
  const candidates = definitions === undefined ? [] : replaceCandidates(d, definitions);
  const restorable = d.state === "retired" && d.retiredAt !== null && restoreWindowOpen(d.retiredAt) && !tokenLocked;

  return (
    <>
      {d.state === "draft" && !tokenLocked && (
        <ConfirmDialog
          trigger={<Button variant="primary">{s.preferences.publish}</Button>}
          title={s.preferences.publishTitle(d.key)}
          body={s.preferences.publishBody}
          confirmLabel={s.preferences.publish}
          onConfirm={publishDraft}
        />
      )}
      {editable && <EditPreferenceSheet projectKey={projectKey} detail={d} onSaved={onChanged} trigger={<Button variant="primary">{s.detail.edit}</Button>} />}
      {d.state !== "retired" && (
        <RenamePreferenceSheet
          projectKey={projectKey}
          detail={d}
          trigger={<Button>{s.detail.rename}</Button>}
          onRenamed={(key) => navigate(preferencePath(projectKey, d.segment, key), { replace: true })}
        />
      )}
      {/* Any admin may discard a draft: it removes code, and puts none in service. */}
      {d.state === "draft" && (
        <TypedConfirmDialog
          trigger={<Button variant="danger">{s.detail.discardDraft}</Button>}
          title={s.detail.discardDraftTitle(d.key)}
          intro={s.detail.discardDraftBody}
          confirmKey={d.key}
          fieldLabel={s.detail.discardDraftConfirmLabel(d.key)}
          fieldHelp={s.detail.discardDraftConfirmHelp}
          confirmLabel={s.detail.discardDraft}
          onConfirm={discardDraft}
        />
      )}
      {d.state === "public" && <DeprecateSheet projectKey={projectKey} detail={d} definitions={definitions} onDone={onChanged} trigger={<Button>{s.detail.deprecate}</Button>} />}
      {/* A replace needs another public preference of the same scope: without one, the action cannot run. */}
      {d.state === "public" && candidates.length > 0 && (
        <ReplaceSheet projectKey={projectKey} detail={d} candidates={candidates} onDone={onChanged} trigger={<Button>{s.migrate.replace}</Button>} />
      )}
      {((d.state === "deprecated" && !tokenLocked) || restorable) && (
        <ConfirmDialog
          trigger={<Button>{s.detail.restore}</Button>}
          title={s.detail.restoreTitle(d.key)}
          body={d.state === "deprecated" ? s.detail.restoreToPublic : s.detail.restoreToDeprecated}
          confirmLabel={s.detail.restore}
          onConfirm={() => move(d.state === "deprecated" ? "public" : "deprecated", s.detail.restored(d.key))}
        />
      )}
      {d.state === "deprecated" && (
        <ConfirmDialog
          trigger={<Button variant="danger">{s.detail.retire}</Button>}
          title={s.detail.retireTitle(d.key)}
          body={s.detail.retireBody}
          confirmLabel={s.detail.retire}
          tone="danger"
          onConfirm={() => move("retired", s.detail.retired(d.key))}
        />
      )}
    </>
  );
}

/** What the state means for apps: a draft is not served, a deprecation has a sunset and a replacement, a retirement a window. */
function StateBanner({ detail: d, projectKey, readOnly, forward }: { detail: PreferenceDetail; projectKey: string; readOnly: boolean; /** Whether writes are copied to the replacement. */ forward: ReactNode }) {
  if (d.state === "draft") return <Banner title={s.preferences.state.draft}>{s.detail.draftNote}</Banner>;
  if (d.state === "deprecated" && d.deprecated !== null) {
    const dep = d.deprecated;
    return (
      <Banner tone="warning" title={s.detail.deprecatedTitle}>
        {dep.since !== null && (
          <p>
            <Time at={dep.since} text={s.detail.deprecatedSince} />
          </p>
        )}
        <p>{dep.sunset !== null ? s.detail.sunset(dateLabel(dep.sunset)) : s.detail.noSunset}</p>
        {dep.replacedBy !== null && (
          <p>
            {s.detail.replacedBy}{" "}
            <Link to={preferencePath(projectKey, dep.replacedBy.segment, dep.replacedBy.key)} className="font-mono font-medium underline underline-offset-2 hover:decoration-2">
              {`${dep.replacedBy.segment}/${dep.replacedBy.key}`}
            </Link>
          </p>
        )}
        {forward}
      </Banner>
    );
  }
  if (d.state === "retired" && d.retiredAt !== null) {
    const until = d.retiredAt + RESTORE_WINDOW_DAYS * DAY_MS;
    return (
      <Banner tone="danger" title={s.detail.retiredTitle}>
        <p>
          <Time at={d.retiredAt} text={s.detail.retiredBody} />
        </p>
        {/* In a retired project or segment no restore is offered, so the one banner says why instead of a restore date. */}
        <p>{readOnly ? s.detail.readOnly : restoreWindowOpen(d.retiredAt) ? s.detail.restoreUntil(dateLabel(until)) : s.detail.restoreOver}</p>
      </Banner>
    );
  }
  return null;
}

/** What apps read now for a project-scope preference, with its source, and the value editor. */
function ValueCard({ projectKey, detail: d, options, readOnly }: { projectKey: string; detail: PreferenceDetail; options: OfferedOptions | undefined; readOnly: boolean }) {
  const values = useGet<SegmentValues>(admin.segmentValuesPath(projectKey, d.segment));
  const editButton = useRef<HTMLButtonElement>(null);
  const edit = useInlineEdit(editButton);
  const data = values.data;
  const slot = slotOf(data, d.key);
  const write = async (body: ValuesWrite) => {
    await admin.writeSegmentValues(projectKey, d.segment, { ...body, ...(data !== undefined ? { ifRevision: data.revision } : {}) });
    values.reload();
  };
  return (
    <Card
      title={s.values.card}
      intro={s.values.cardIntro}
      actions={
        slot !== undefined && !readOnly && !edit.editing ? (
          // "Edit value": the page header has an Edit of the definition too.
          <Button ref={editButton} aria-label={s.values.editLabel(d.key)} onClick={edit.open}>
            {s.values.editValue}
          </Button>
        ) : undefined
      }
    >
      {values.error !== undefined ? (
        <ErrorState error={values.error} title={s.values.loadFailed} onRetry={values.reload} />
      ) : data === undefined ? (
        <Skeleton rows={1} />
      ) : (
        slot !== undefined && (
          <>
            <ValueSummary slot={slot} definition={d.definition} large />
            {edit.editing && (
              <ValueEditor prefKey={d.key} definition={d.definition} options={options} slot={slot} revision={data.revision} write={write} onReload={values.reload} onClose={edit.close} />
            )}
          </>
        )
      )}
    </Card>
  );
}

/** The definition as labelled rows. */
function DefinitionView({ definition: def }: { definition: PreferenceDefinition }) {
  const f = s.detail.field;
  const el = def.element;
  const rules = Object.entries(def.constraints ?? {});
  const rows: [string, ReactNode][] =[[f.type, <code key="t" className="font-mono">{typeLabel(def)}</code>]];
  if (el !== undefined) {
    rows.push([
      f.element,
      el.type === "object" ? (
        <ul key="e" className="flex flex-col gap-0.5">
          {Object.entries(el.fields).map(([name, field]) => (
            <li key={name} className="font-mono">
              {`${name}: ${field.type}`}
              {field.required === true && <span className="font-sans text-muted">{` (${f.required})`}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <code key="e" className="font-mono">
          {el.type}
        </code>
      ),
    ]);
  }
  rows.push([f.nullable, def.nullable === true ? s.common.yes : s.common.no]);
  rows.push([
    f.default,
    isJsonBlock(def.default) ? (
      <JsonBlock key="d" value={def.default} />
    ) : (
      <code key="d" className="font-mono wrap-anywhere">
        {JSON.stringify(def.default)}
      </code>
    ),
  ]);
  rows.push([
    f.rules,
    rules.length === 0 ? (
      <span className="text-muted">{s.common.none}</span>
    ) : (
      <ul key="r" className="flex flex-col gap-0.5">
        {rules.map(([name, value]) => (
          <li key={name} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-muted">{s.detail.diffField[`constraints.${name}`] ?? name}:</span>
            {/* The allowed values as chips, one per value, so a long list wraps between values. */}
            {name === "enum" ? <ValueView value={value as unknown} /> : <code className="font-mono wrap-anywhere">{JSON.stringify(value)}</code>}
          </li>
        ))}
      </ul>
    ),
  ]);
  rows.push([f.description, def.description !== undefined && def.description !== "" ? def.description : <span className="text-muted">{s.common.none}</span>]);
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-[10rem_1fr]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted">{label}</dt>
          <dd className="-mt-2 min-w-0 break-words sm:mt-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The pending revision: its class and reasons, the diff, the impact, and Publish (or Migrate values) and Discard. */
function PendingCard({
  projectKey,
  detail: d,
  pending: p,
  readOnly,
  tokenLocked,
  tokenUser,
  onChanged,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  pending: PendingRevision;
  readOnly: boolean;
  tokenLocked: boolean;
  tokenUser: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const migrating = p.class === "migrating";
  const served = d.state === "public" || d.state === "deprecated";
  const publishable = !readOnly && !tokenLocked && served;
  // A migration publishes the pending definition: only that one decides whether an admin token may run it.
  const migratable = !readOnly && served && !(tokenUser && holdsFunction(p.definition));
  // The diff shows a function's size. Its new code is shown in full here, so the admin reads it before publishing.
  const newCode = (["options", "default"] as const).flatMap((kind) => {
    const after = p.definition.functions?.[kind]?.source;
    return after !== undefined && after !== d.definition.functions?.[kind]?.source ? [{ kind, code: after }] : [];
  });
  const publish = async () => {
    const done = await admin.publishRevision(projectKey, d.segment, d.key);
    toast(s.detail.revisionPublished(d.key, done.version));
    onChanged();
  };
  const discard = async () => {
    await admin.discardRevision(projectKey, d.segment, d.key);
    toast(s.detail.discarded);
    onChanged();
  };
  const i = p.impact;

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          {s.detail.pendingTitle(p.version)}
          <ClassBadge value={p.class} />
        </span>
      }
      intro={
        <>
          <p>{s.detail.pendingIntro}</p>
          <p>{s.detail.classHelp[p.class]}</p>
        </>
      }
      actions={
        readOnly ? undefined : (
          <>
            {migrating
              ? migratable && <MigrateSheet projectKey={projectKey} detail={d} pending={p} onDone={onChanged} trigger={<Button variant="primary">{s.migrate.open}</Button>} />
              : publishable && (
                  <ConfirmDialog
                    trigger={<Button variant="primary">{s.detail.publishRevision}</Button>}
                    title={s.detail.publishRevisionTitle(d.key, p.version)}
                    body={p.class === "widening" ? s.detail.publishWideningBody : s.detail.publishRevisionBody}
                    confirmLabel={s.detail.publishRevision}
                    onConfirm={publish}
                  />
                )}
            <ConfirmDialog
              trigger={<Button>{s.detail.discard}</Button>}
              title={s.detail.discardTitle}
              body={s.detail.discardBody}
              confirmLabel={s.detail.discard}
              tone="danger"
              onConfirm={discard}
            />
          </>
        )
      }
    >
      {migrating && (
        <Banner tone="danger" title={s.detail.classes.migrating}>
          {s.detail.migratingBlocked}
        </Banner>
      )}
      {p.reasons.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">{s.detail.reasons}</h3>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-5">
            {p.reasons.map((r) => (
              <li key={r} className="break-words">
                {r}
              </li>
            ))}
          </ul>
        </div>
      )}
      <DiffList changes={p.changes} />
      {newCode.map(({ kind, code }) => (
        <div key={kind} className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">{s.detail.pendingCode(kind)}</h3>
          <CodeView code={code} label={s.detail.pendingCode(kind)} />
        </div>
      ))}
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{s.detail.impact}</h3>
        <ul className="flex flex-col gap-1 text-sm leading-5">
          <li>{s.detail.stored(i.stored.users + i.stored.project)}</li>
          <li className={i.failing > 0 ? "font-medium text-danger-soft-fg" : ""}>{s.detail.failing(i.failing)}</li>
          <li>{s.detail.following(i.followingDefault, d.scope)}</li>
        </ul>
        {i.samples.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-muted">{s.detail.samples}</h4>
            <ul className="divide-y divide-border overflow-hidden rounded-md border border-border text-xs">
              {i.samples.map((sample, n) => (
                <li key={n} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
                  <code className="font-mono wrap-anywhere">{sample.before}</code>
                  <span aria-hidden="true" className="text-muted">
                    <ChevronRightIcon />
                  </span>
                  <span className="sr-only">{s.detail.diff.after}</span>
                  <code className="font-mono wrap-anywhere">{sample.after}</code>
                  <Badge tone={sample.fits ? "success" : "danger"}>{sample.fits ? s.detail.sampleFits : s.detail.sampleFails}</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-sm leading-5">
          <span className="text-muted">{s.detail.readers}: </span>
          {i.readers.length > 0 ? <span className="font-mono">{i.readers.join(", ")}</span> : s.detail.noReaders}
        </p>
      </div>
      <p className="text-xs leading-5 text-muted">
        {p.note !== null && p.note !== "" && <span className="block text-sm text-fg">{`${s.detail.note}: ${p.note}`}</span>}
        <Time at={p.createdAt} text={(when) => s.detail.by(actorLabel(p.createdBy), when)} />
      </p>
    </Card>
  );
}

/** The published versions, newest first, and a diff between any two of them. */
function VersionsCard({ versions }: { versions: VersionInfo[] }) {
  const [to, setTo] = useState<number | undefined>(undefined);
  const [from, setFrom] = useState<number | undefined>(undefined);
  const newest = versions[0];
  const toVersion = versions.find((v) => v.version === to) ?? newest;
  const fromVersion = versions.find((v) => v.version === from) ?? versions[1];

  return (
    <Card title={s.detail.versions}>
      {versions.length === 0 ? (
        <p className="text-sm text-muted">{s.detail.versionsEmpty}</p>
      ) : (
        <ol className="divide-y divide-border overflow-hidden rounded-md border border-border">
          {versions.map((v) => (
            <li key={v.version} className="flex flex-col gap-0.5 px-3 py-2.5 text-sm">
              <span className="font-medium">{s.detail.version(v.version)}</span>
              {v.publishedAt !== null && (
                <span className="text-xs text-muted">
                  <Time at={v.publishedAt} text={(when) => s.detail.publishedBy(actorLabel(v.publishedBy ?? v.createdBy), when)} />
                </span>
              )}
              {v.note !== null && v.note !== "" && <span className="text-sm leading-5 break-words">{v.note}</span>}
            </li>
          ))}
        </ol>
      )}
      {versions.length === 1 && <p className="text-sm text-muted">{s.detail.onlyOne}</p>}
      {versions.length >= 2 && fromVersion !== undefined && toVersion !== undefined && (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{s.detail.compare}</h3>
          <div className="grid grid-cols-2 gap-3 sm:max-w-sm">
            <VersionSelect label={s.detail.compareFrom} versions={versions} value={fromVersion.version} onChange={setFrom} />
            <VersionSelect label={s.detail.compareTo} versions={versions} value={toVersion.version} onChange={setTo} />
          </div>
          <VersionDiff from={fromVersion} to={toVersion} />
        </div>
      )}
    </Card>
  );
}

function VersionSelect({ label, versions, value, onChange }: { label: string; versions: VersionInfo[]; value: number; onChange: (v: number) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <PlainSelect id={id} value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {versions.map((v) => (
          <option key={v.version} value={v.version}>
            {s.detail.version(v.version)}
          </option>
        ))}
      </PlainSelect>
    </div>
  );
}

function VersionDiff({ from, to }: { from: VersionInfo; to: VersionInfo }) {
  if (from.version === to.version) return <p className="text-sm text-muted">{s.detail.compareSame}</p>;
  const changes = diffDefinitions(from.definition, to.definition);
  if (changes.length === 0) return <p className="text-sm text-muted">{s.detail.noDiff}</p>;
  return <DiffList changes={changes} />;
}

/** The live aliases: old keys that still reach this preference, each with its end and a Remove action. */
function AliasesCard({ projectKey, detail: d, readOnly, onChanged }: { projectKey: string; detail: PreferenceDetail; readOnly: boolean; onChanged: () => void }) {
  const toast = useToast();
  return (
    <Card title={s.detail.aliases} intro={d.aliases.length > 0 ? s.detail.aliasesIntro : undefined}>
      {d.aliases.length === 0 ? (
        <p className="text-sm text-muted">{s.detail.aliasesEmpty}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border">
          {d.aliases.map((a) => (
            <li key={a.key} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 flex-col">
                <span className="font-mono text-sm break-all">{a.key}</span>
                <span className="text-xs text-muted">{a.endsAt === null ? s.detail.aliasForever : s.detail.aliasUntil(dateLabel(a.endsAt))}</span>
              </div>
              {!readOnly && (
                <ConfirmDialog
                  trigger={
                    <Button size="sm" aria-label={s.detail.removeAliasLabel(a.key)}>
                      {s.detail.removeAlias}
                    </Button>
                  }
                  title={s.detail.removeAliasTitle(a.key)}
                  body={s.detail.removeAliasBody}
                  confirmLabel={s.detail.removeAlias}
                  tone="danger"
                  onConfirm={async () => {
                    await admin.removeAlias(projectKey, d.segment, d.key, a.key);
                    toast(s.detail.aliasRemoved(a.key));
                    onChanged();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** When the preference was last read, and by which tokens. Reads are only starting to be recorded. */
function UsageCard({ usage }: { usage: PreferenceDetail["usage"] }) {
  return (
    <Card title={s.detail.usage}>
      {usage.lastReadAt === null ? (
        <div className="flex flex-col gap-1 text-sm leading-6">
          <p className="font-medium">{s.detail.notRead}</p>
          <p className="text-muted">{s.detail.notReadHelp}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2 text-sm leading-6">
          <p>
            <Time at={usage.lastReadAt} text={s.detail.lastRead} />
          </p>
          {usage.readers.length > 0 && (
            <>
              <h3 className="text-sm font-medium">{s.detail.readersTitle}</h3>
              <ul className="flex flex-col gap-0.5">
                {usage.readers.map((r) => (
                  <li key={r.name}>
                    <span className="font-mono">{r.name}</span> <span className="text-muted">
                      <Time at={r.lastReadAt} text={s.detail.readerLast} />
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
