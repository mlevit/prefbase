import { admin, useGet, type Definitions, type ProjectInfo } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Banner } from "../components/Banner.js";
import { Button, buttonClass } from "../components/Button.js";
import { ErrorState } from "../components/ErrorState.js";
import { Breadcrumb, PageHeader } from "../components/Layout.js";
import { PageSpinner } from "../components/Spinner.js";
import { Tabs } from "../components/Tabs.js";
import { Link, projectPath, TABS, type Tab } from "../router.js";
import { s } from "../strings.js";
import { AuditTab } from "./AuditTab.js";
import { DefinitionTab } from "./DefinitionTab.js";
import { PreferencesTab } from "./PreferencesTab.js";
import { DeleteProjectDialog, ProjectSheet } from "./ProjectSheet.js";
import { TokensTab } from "./TokensTab.js";
import { UsersTab } from "./UsersTab.js";

/** One project: its name, then a tab per section. Each tab has its own address. A retired project is read-only. */
export function ProjectScreen({ projectKey, tab }: { projectKey: string; tab: Tab }) {
  const project = useGet<ProjectInfo>(admin.projectPath(projectKey));
  // The Edit sheet offers Retire only when every preference is retired.
  const definitions = useGet<Definitions>(admin.definitionsPath(projectKey));
  const reload = () => {
    project.reload();
    definitions.reload();
  };

  if (project.error !== undefined) {
    const missing = project.error.status === 404;
    return (
      <>
        <title>{`${projectKey} · ${s.app.name}`}</title>
        <PageHeader title={projectKey} eyebrow={<Trail />} />
        <ErrorState error={project.error} title={missing ? s.project.notFound : s.errors.loadFailed} {...(missing ? {} : { onRetry: project.reload })} />
        {missing && (
          <div>
            <Link to="/" className={buttonClass("secondary")}>
              {s.errors.backToProjects}
            </Link>
          </div>
        )}
      </>
    );
  }
  if (project.data === undefined) return <PageSpinner />;

  const p = project.data;
  const retired = p.state === "retired";
  return (
    <>
      <title>{`${s.project.tabs[tab]} · ${p.name} · ${s.app.name}`}</title>
      <PageHeader
        eyebrow={<Trail />}
        title={p.name}
        intro={
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              {p.key !== p.name && <Badge mono>{p.key}</Badge>}
              <span className="text-xs text-muted">{s.projects.definitionVersion(p.definitionVersion)}</span>
              {retired && <Badge>{s.projects.retired}</Badge>}
            </div>
            {p.description !== null && p.description !== "" && <p className="max-w-prose">{p.description}</p>}
          </div>
        }
        actions={
          // A retired project is read-only, so it offers only the delete.
          retired ? (
            <DeleteProjectDialog project={p} trigger={<Button>{s.project.delete}</Button>} />
          ) : (
            <ProjectSheet
              project={p}
              allRetired={definitions.data?.preferences.every((x) => x.state === "retired") ?? false}
              onChanged={reload}
              trigger={<Button>{s.project.edit}</Button>}
            />
          )
        }
      />
      {retired && <Banner title={s.project.retiredTitle}>{s.project.retiredBody}</Banner>}
      <Tabs label={s.project.sections} current={tab} items={TABS.map((t) => ({ id: t, label: s.project.tabs[t], to: projectPath(p.key, t) }))} />
      <section aria-label={s.project.tabs[tab]} className="flex flex-col gap-5">
        {tab === "preferences" && <PreferencesTab projectKey={p.key} readOnly={retired} onChanged={reload} />}
        {tab === "users" && <UsersTab projectKey={p.key} />}
        {tab === "tokens" && <TokensTab projectKey={p.key} />}
        {tab === "audit" && <AuditTab projectKey={p.key} />}
        {tab === "definition" && <DefinitionTab projectKey={p.key} readOnly={retired} onChanged={reload} />}
      </section>
    </>
  );
}

function Trail() {
  return <Breadcrumb trail={[{ label: s.project.breadcrumb, to: "/" }]} />;
}
