import { useId, useRef } from "react";
import { admin, mayPublishFunctions, useGet, type Definitions, type PreferenceState, type SegmentValues, type ValuesWrite } from "../api.js";
import { Badge, type BadgeTone } from "../components/Badge.js";
import { FunctionPill } from "../components/FunctionPill.js";
import { Key } from "../components/Key.js";
import { Button } from "../components/Button.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState } from "../components/ErrorState.js";
import { ChevronRightIcon, PlusIcon } from "../components/icons.js";
import { Skeleton } from "../components/Spinner.js";
import { useToast } from "../components/Toast.js";
import { holdsFunction } from "../definition.js";
import { defaultSummary, typeLabel } from "../format.js";
import { Link, preferencePath, projectPath } from "../router.js";
import { useMe } from "../session.js";
import { s } from "../strings.js";
import { Cleanup } from "./Cleanup.js";
import { NewPreferenceSheet, NewSegmentSheet } from "./PreferenceSheets.js";
import { SegmentSheet, type SegmentRow } from "./SegmentSheet.js";
import { slotOf, useInlineEdit, ValueEditor, ValueSummary } from "./ValueEditor.js";

export const STATE_TONE: Record<PreferenceState, BadgeTone> = { draft: "warning", public: "success", deprecated: "danger", retired: "neutral" };

type Preference = Definitions["preferences"][number];

/**
 * The segments of a project, each with its preferences. A row opens the preference's page. Drafts have a Publish
 * action. In a retired project (`readOnly`) every change is hidden.
 */
export function PreferencesTab({ projectKey, readOnly, onChanged }: { projectKey: string; readOnly: boolean; onChanged: () => void }) {
  const defs = useGet<Definitions>(admin.definitionsPath(projectKey));
  const refresh = () => {
    defs.reload();
    onChanged();
  };

  if (defs.error !== undefined) return <ErrorState error={defs.error} onRetry={refresh} />;
  if (defs.data === undefined) return <Skeleton rows={4} />;

  const segments: SegmentRow[] = defs.data.segments.map((seg) => ({ ...seg, retired: seg.state === "retired" }));
  const { preferences } = defs.data;
  const activeKeys = segments.filter((seg) => !seg.retired).map((seg) => seg.key);

  if (segments.length === 0) {
    return readOnly ? (
      <EmptyState title={s.preferences.emptyTitle} body={s.project.retiredBody} />
    ) : (
      <EmptyState
        title={s.preferences.emptyTitle}
        body={s.preferences.emptyBody}
        action={
          <NewSegmentSheet
            projectKey={projectKey}
            onCreated={refresh}
            trigger={
              <Button variant="primary">
                <PlusIcon />
                {s.preferences.newSegment}
              </Button>
            }
          />
        }
      />
    );
  }

  return (
    <>
      {!readOnly && (
        // On a phone both buttons share the width, and take a line each where they do not fit side by side (320 px).
        <div className="flex flex-wrap gap-2 sm:justify-end [&>*]:grow sm:[&>*]:grow-0">
          <NewSegmentSheet
            projectKey={projectKey}
            onCreated={refresh}
            trigger={
              <Button>
                <PlusIcon />
                {s.preferences.newSegment}
              </Button>
            }
          />
          {activeKeys.length > 0 && (
            <NewPreferenceSheet
              projectKey={projectKey}
              segments={activeKeys}
              initialSegment={activeKeys[0] ?? ""}
              onCreated={refresh}
              trigger={
                <Button variant="primary">
                  <PlusIcon />
                  {s.preferences.newPreference}
                </Button>
              }
            />
          )}
        </div>
      )}
      {segments.map((segment) => (
        <SegmentSection
          key={segment.key}
          projectKey={projectKey}
          segment={segment}
          count={segments.length}
          activeKeys={activeKeys}
          readOnly={readOnly}
          preferences={preferences.filter((p) => p.segment === segment.key)}
          onChanged={refresh}
        />
      ))}
      <Cleanup projectKey={projectKey} onChanged={refresh} />
    </>
  );
}

function SegmentSection({
  projectKey,
  segment,
  count,
  activeKeys,
  readOnly,
  preferences,
  onChanged,
}: {
  projectKey: string;
  segment: SegmentRow;
  count: number;
  activeKeys: string[];
  readOnly: boolean;
  preferences: Preference[];
  onChanged: () => void;
}) {
  const id = useId();
  const user = segment.scope === "user";
  const locked = readOnly || segment.retired;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          {/* The first line (24 px) shares a centre line with the Edit button beside it (32 px, 44 px on touch), also
              when a long key wraps to more lines. */}
          <div className="flex flex-wrap items-center gap-2 pt-1 pointer-coarse:pt-2.5">
            <h2 id={id} className="font-mono text-base font-semibold wrap-anywhere">
              <Key>{segment.key}</Key>
            </h2>
            <Badge tone="accent" title={user ? s.preferences.scopeUserTitle : s.preferences.scopeProjectTitle}>
              {user ? s.preferences.scopeUser : s.preferences.scopeProject}
            </Badge>
            {segment.retired && <Badge>{s.segments.retired}</Badge>}
          </div>
          {segment.description !== null && segment.description !== "" && <p className="text-sm leading-6 text-muted">{segment.description}</p>}
          {user && (
            <p className="text-sm leading-6 text-muted">
              {s.values.perUser}{" "}
              <Link to={projectPath(projectKey, "users")} className="font-medium text-fg underline underline-offset-2 hover:decoration-2">
                {s.values.perUserLink}
              </Link>
              .
            </p>
          )}
        </div>
        {!readOnly && (
          <SegmentSheet
            projectKey={projectKey}
            segment={segment}
            count={count}
            allRetired={preferences.every((p) => p.state === "retired")}
            onChanged={onChanged}
            trigger={
              <Button size="sm" aria-label={s.segments.editLabel(segment.key)}>
                {s.segments.edit}
              </Button>
            }
          />
        )}
      </div>
      {preferences.length === 0 ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border-strong px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-muted">{s.preferences.segmentEmpty}</p>
          {!locked && (
            <NewPreferenceSheet
              projectKey={projectKey}
              segments={activeKeys}
              initialSegment={segment.key}
              onCreated={onChanged}
              trigger={
                <Button size="sm" aria-label={s.preferences.newPreferenceIn(segment.key)}>
                  <PlusIcon />
                  {s.preferences.newPreference}
                </Button>
              }
            />
          )}
        </div>
      ) : !user && !segment.retired ? (
        <ProjectValueList projectKey={projectKey} segment={segment.key} labelledBy={id} preferences={preferences} locked={locked} onChanged={onChanged} />
      ) : (
        <PreferenceList projectKey={projectKey} labelledBy={id} preferences={preferences} locked={locked} onChanged={onChanged} />
      )}
    </section>
  );
}

interface ListProps {
  projectKey: string;
  labelledBy: string;
  preferences: Preference[];
  locked: boolean;
  onChanged: () => void;
}

/** What a row needs to show and edit the value of a project-scope segment. */
interface ValuesOfList {
  data: SegmentValues | undefined;
  write: (body: ValuesWrite) => Promise<void>;
  reload: () => void;
}

/** The preferences of a project-scope segment, each with the value apps read now. A failed read keeps the rows. */
function ProjectValueList({ segment, ...props }: ListProps & { segment: string }) {
  const values = useGet<SegmentValues>(admin.segmentValuesPath(props.projectKey, segment));
  const revision = values.data?.revision;
  const write = async (body: ValuesWrite) => {
    await admin.writeSegmentValues(props.projectKey, segment, { ...body, ...(revision !== undefined ? { ifRevision: revision } : {}) });
    values.reload();
  };
  return (
    <>
      {values.error !== undefined && <ErrorState error={values.error} title={s.values.loadFailed} onRetry={values.reload} />}
      <PreferenceList {...props} values={{ data: values.data, write, reload: values.reload }} />
    </>
  );
}

function PreferenceList({ projectKey, labelledBy, preferences, locked, onChanged, values }: ListProps & { values?: ValuesOfList }) {
  return (
    <ul className="divide-y divide-border rounded-lg border border-border bg-surface" aria-labelledby={labelledBy}>
      {preferences.map((p) => (
        <PreferenceRow key={p.key} projectKey={projectKey} preference={p} locked={locked} onChanged={onChanged} values={values} />
      ))}
    </ul>
  );
}

/**
 * One preference. The key is a link whose hit area covers the row. The Publish and Edit buttons sit above it. In a
 * project-scope segment the row shows the value apps read, and Edit opens the value editor under the row. While it is
 * open the row is not a link, so a click in the editor stays there.
 */
function PreferenceRow({
  projectKey,
  preference: p,
  locked,
  onChanged,
  values,
}: {
  projectKey: string;
  preference: Preference;
  locked: boolean;
  onChanged: () => void;
  values: ValuesOfList | undefined;
}) {
  const toast = useToast();
  const me = useMe();
  const editButton = useRef<HTMLButtonElement>(null);
  const edit = useInlineEdit(editButton);
  const def = p.definition;
  const slot = slotOf(values?.data, p.key);
  // A draft that holds function code is published only by a person who signed in, or an admin token with the
  // functions scope (another admin token gets 403).
  const tokenLocked = !mayPublishFunctions(me) && holdsFunction(def);
  const publish = async () => {
    await admin.publish(projectKey, p.segment, p.key);
    toast(s.preferences.published(p.key));
    onChanged();
  };
  return (
    <li
      className={`relative flex flex-col gap-3 px-4 py-3 transition-colors first:rounded-t-lg last:rounded-b-lg motion-reduce:transition-none ${edit.editing ? "" : "hover:bg-surface-2"}`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link
              to={preferencePath(projectKey, p.segment, p.key)}
              className={`rounded-sm py-0.5 font-mono text-sm font-medium wrap-anywhere hover:underline hover:underline-offset-2 ${edit.editing ? "touch-target" : "after:absolute after:inset-0 after:rounded-lg"}`}
            >
              <Key>{p.key}</Key>
            </Link>
            <Badge mono>{typeLabel(def)}</Badge>
            <FunctionPill def={def} />
            <Badge tone={STATE_TONE[p.state]}>{s.preferences.state[p.state]}</Badge>
          </div>
          {slot !== undefined ? (
            <ValueSummary slot={slot} definition={def} />
          ) : (
            <p className="truncate text-xs leading-5 text-muted" title={JSON.stringify(def.default)}>
              {s.preferences.defaultLabel} <code className="font-mono text-fg">{defaultSummary(def.default)}</code>
            </p>
          )}
          {def.description !== undefined && def.description !== "" && <p className="text-sm leading-5 text-muted">{def.description}</p>}
          {p.state === "draft" && !locked && tokenLocked && <p className="text-xs leading-5 text-muted">{s.functions.rowTokenLocked}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {p.state === "draft" && !locked && !tokenLocked && (
            <div className="relative">
              <ConfirmDialog
                trigger={
                  <Button size="sm" aria-label={s.preferences.publishLabel(p.key)}>
                    {s.preferences.publish}
                  </Button>
                }
                title={s.preferences.publishTitle(p.key)}
                body={s.preferences.publishBody}
                confirmLabel={s.preferences.publish}
                onConfirm={publish}
              />
            </div>
          )}
          {slot !== undefined && !locked && !edit.editing && (
            <div className="relative">
              <Button ref={editButton} size="sm" aria-label={s.values.editLabel(p.key)} onClick={edit.open}>
                {s.values.edit}
              </Button>
            </div>
          )}
          <span className="text-muted" aria-hidden="true">
            <ChevronRightIcon />
          </span>
        </div>
      </div>
      {edit.editing && slot !== undefined && values?.data !== undefined && (
        <ValueEditor prefKey={p.key} definition={def} options={p.options} slot={slot} revision={values.data.revision} write={values.write} onReload={values.reload} onClose={edit.close} />
      )}
    </li>
  );
}
