import { useId, useRef, type ReactNode } from "react";
import { admin, useGet, type Definitions, type ProjectInfo, type Resource, type UserValues, type ValuesWrite } from "../api.js";
import { Badge } from "../components/Badge.js";
import { FunctionPill } from "../components/FunctionPill.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState } from "../components/ErrorState.js";
import { Key } from "../components/Key.js";
import { Breadcrumb, PageHeader } from "../components/Layout.js";
import { PageSpinner, Skeleton } from "../components/Spinner.js";
import { typeLabel } from "../format.js";
import { Link, preferencePath, projectPath } from "../router.js";
import { s } from "../strings.js";
import { STATE_TONE } from "./PreferencesTab.js";
import { slotOf, useInlineEdit, ValueEditor, ValueSummary } from "./ValueEditor.js";
import { Time } from "../components/Time.js";

type Preference = Definitions["preferences"][number];
type Segment = Definitions["segments"][number];

/**
 * One user's values: each active user-scope segment, with each served preference's value, its source and Edit. The
 * user's first and last seen come with the first segment's values. A user that no app has read gets the defaults and
 * no Edit: a write would answer 404, because an admin write never creates a user.
 */
export function UserScreen({ projectKey, userId }: { projectKey: string; userId: string }) {
  const project = useGet<ProjectInfo>(admin.projectPath(projectKey));
  const definitions = useGet<Definitions>(admin.definitionsPath(projectKey));
  const error = project.error ?? definitions.error;
  if (error !== undefined) {
    return (
      <>
        <Head projectKey={projectKey} projectName={project.data?.name ?? projectKey} userId={userId} />
        <ErrorState
          error={error}
          {...(error.status === 404
            ? {}
            : {
                onRetry: () => {
                  project.reload();
                  definitions.reload();
                },
              })}
        />
      </>
    );
  }
  if (project.data === undefined || definitions.data === undefined) return <PageSpinner />;

  // Only a public or deprecated preference is served, and a retired segment serves nothing.
  const served = definitions.data.preferences.filter((p) => p.scope === "user" && (p.state === "public" || p.state === "deprecated"));
  const segments = definitions.data.segments.filter((seg) => seg.scope === "user" && served.some((p) => p.segment === seg.key));
  const [first, ...rest] = segments;
  if (first === undefined) {
    return (
      <>
        <Head projectKey={projectKey} projectName={project.data.name} userId={userId} />
        <EmptyState title={s.user.noSegmentsTitle} body={s.user.noSegmentsBody} />
      </>
    );
  }
  return (
    <UserValuesPage
      projectKey={projectKey}
      projectName={project.data.name}
      readOnly={project.data.state === "retired"}
      userId={userId}
      first={first}
      rest={rest}
      preferences={served}
    />
  );
}

function UserValuesPage({
  projectKey,
  projectName,
  readOnly,
  userId,
  first,
  rest,
  preferences,
}: {
  projectKey: string;
  projectName: string;
  readOnly: boolean;
  userId: string;
  first: Segment;
  rest: Segment[];
  preferences: Preference[];
}) {
  // The first segment's answer also says whether the user is registered, and when an app saw them.
  const head = useGet<UserValues>(admin.userValuesPath(projectKey, userId, first.key));
  const info = head.data;
  const unknown = info?.registered === false;
  const card = (segment: Segment) => ({
    projectKey,
    userId,
    segment,
    preferences: preferences.filter((p) => p.segment === segment.key),
    readOnly: readOnly || unknown,
  });
  return (
    <>
      <Head
        projectKey={projectKey}
        projectName={projectName}
        userId={userId}
        intro={
          info === undefined ? undefined : info.registered && info.firstSeenAt !== null && info.lastSeenAt !== null ? (
            <span className="flex flex-wrap gap-x-2">
              <span>
                {s.users.firstSeen} <Time at={info.firstSeenAt} />
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {s.users.lastSeen} <Time at={info.lastSeenAt} />
              </span>
            </span>
          ) : (
            <Badge tone="warning">{s.user.notRegistered}</Badge>
          )
        }
      />
      {unknown && <Banner title={s.user.notRegisteredTitle}>{s.user.notRegisteredBody}</Banner>}
      <SegmentCard {...card(first)} values={head} />
      {rest.map((segment) => (
        <FetchedSegmentCard key={segment.key} {...card(segment)} />
      ))}
    </>
  );
}

function Head({ projectKey, projectName, userId, intro }: { projectKey: string; projectName: string; userId: string; intro?: ReactNode }) {
  return (
    <>
      <title>{`${userId} · ${projectName} · ${s.app.name}`}</title>
      <PageHeader
        eyebrow={
          <Breadcrumb
            trail={[
              { label: s.project.breadcrumb, to: "/" },
              { label: projectName, to: projectPath(projectKey) },
              { label: s.user.users, to: projectPath(projectKey, "users") },
            ]}
          />
        }
        title={
          <span className="font-mono wrap-anywhere">
            <Key>{userId}</Key>
          </span>
        }
        intro={intro}
      />
    </>
  );
}

interface CardProps {
  projectKey: string;
  userId: string;
  segment: Segment;
  preferences: Preference[];
  readOnly: boolean;
}

function FetchedSegmentCard(props: CardProps) {
  const values = useGet<UserValues>(admin.userValuesPath(props.projectKey, props.userId, props.segment.key));
  return <SegmentCard {...props} values={values} />;
}

/** One segment of the user, laid out like a segment of the Preferences tab: a row per served preference. */
function SegmentCard({ projectKey, userId, segment, preferences, readOnly, values }: CardProps & { values: Resource<UserValues> }) {
  const id = useId();
  const data = values.data;
  const write = async (body: ValuesWrite) => {
    await admin.writeUserValues(projectKey, userId, segment.key, { ...body, ...(data !== undefined ? { ifRevision: data.revision } : {}) });
    values.reload();
  };
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={id} className="font-mono text-base font-semibold wrap-anywhere">
          <Key>{segment.key}</Key>
        </h2>
        {segment.description !== null && segment.description !== "" && <p className="text-sm leading-6 text-muted">{segment.description}</p>}
      </div>
      {values.error !== undefined ? (
        <ErrorState error={values.error} title={s.values.loadFailed} onRetry={values.reload} />
      ) : data === undefined ? (
        <Skeleton rows={Math.min(preferences.length, 3)} />
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-surface" aria-labelledby={id}>
          {preferences.map((p) => (
            <UserValueRow key={p.key} projectKey={projectKey} preference={p} values={data} readOnly={readOnly} write={write} onReload={values.reload} />
          ))}
        </ul>
      )}
    </section>
  );
}

function UserValueRow({
  projectKey,
  preference: p,
  values,
  readOnly,
  write,
  onReload,
}: {
  projectKey: string;
  preference: Preference;
  values: UserValues;
  readOnly: boolean;
  write: (body: ValuesWrite) => Promise<void>;
  onReload: () => void;
}) {
  const editButton = useRef<HTMLButtonElement>(null);
  const edit = useInlineEdit(editButton);
  const slot = slotOf(values, p.key);
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link to={preferencePath(projectKey, p.segment, p.key)} className="touch-target rounded-sm py-0.5 font-mono text-sm font-medium wrap-anywhere hover:underline hover:underline-offset-2">
              <Key>{p.key}</Key>
            </Link>
            <Badge mono>{typeLabel(p.definition)}</Badge>
            <FunctionPill def={p.definition} />
            {p.state !== "public" && <Badge tone={STATE_TONE[p.state]}>{s.preferences.state[p.state]}</Badge>}
          </div>
          {slot !== undefined && <ValueSummary slot={slot} definition={p.definition} />}
        </div>
        {slot !== undefined && !readOnly && !edit.editing && (
          <Button ref={editButton} size="sm" aria-label={s.values.editLabel(p.key)} onClick={edit.open}>
            {s.values.edit}
          </Button>
        )}
      </div>
      {edit.editing && slot !== undefined && (
        <ValueEditor prefKey={p.key} definition={p.definition} options={p.options} slot={slot} revision={values.revision} write={write} onReload={onReload} onClose={edit.close} />
      )}
    </li>
  );
}
