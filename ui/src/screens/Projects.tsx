import { useState, type FormEvent, type ReactElement } from "react";
import { admin, toApiError, useGet, type ApiError, type ProjectInfo } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Button, buttonClass } from "../components/Button.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState, ErrorText } from "../components/ErrorState.js";
import { Field, Input, Textarea } from "../components/Field.js";
import { ChevronRightIcon, PlusIcon } from "../components/icons.js";
import { PageHeader } from "../components/Layout.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { Skeleton } from "../components/Spinner.js";
import { useToast } from "../components/Toast.js";
import { Time } from "../components/Time.js";
import { Link, navigate, projectPath } from "../router.js";
import { s } from "../strings.js";
import { ImportSheet } from "./ImportSheet.js";

export function ProjectsScreen() {
  const projects = useGet<ProjectInfo[]>(admin.projectsPath);
  const newProject = (trigger: ReactElement) => <NewProjectSheet trigger={trigger} />;
  // A file names its project. The sheet can create it, then the app opens it.
  const importFile = <ImportSheet trigger={<Button>{s.projects.importFile}</Button>} onApplied={(key) => navigate(projectPath(key))} />;

  return (
    <>
      <title>{`${s.projects.title} · ${s.app.name}`}</title>
      <PageHeader
        title={s.projects.title}
        intro={s.projects.intro}
        actions={
          <>
            {/* The whole audit log, the rows of deleted projects included, so the link shows with no project too. */}
            <Link to="/audit" className={buttonClass("ghost")}>
              {s.auditLog.link}
            </Link>
            {projects.data !== undefined && projects.data.length > 0 && (
              <>
                {importFile}
                {newProject(
                  <Button variant="primary">
                    <PlusIcon />
                    {s.projects.new}
                  </Button>,
                )}
              </>
            )}
          </>
        }
      />
      {projects.error !== undefined ? (
        <ErrorState error={projects.error} onRetry={projects.reload} />
      ) : projects.data === undefined ? (
        <Skeleton rows={3} />
      ) : projects.data.length === 0 ? (
        <EmptyState
          title={s.projects.emptyTitle}
          body={s.projects.emptyBody}
          action={
            <div className="flex flex-col gap-2 sm:flex-row">
              {newProject(
                <Button variant="primary">
                  <PlusIcon />
                  {s.projects.new}
                </Button>,
              )}
              {importFile}
            </div>
          }
        />
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2" aria-label={s.projects.title}>
          {projects.data.map((p) => (
            // min-w-0: a grid item is as wide as its content by default, and a long name would push the page sideways.
            <li key={p.id} className="min-w-0">
              <Link
                to={projectPath(p.key)}
                className="group flex h-full items-start gap-3 rounded-lg border border-border bg-surface p-4 transition-colors hover:border-border-strong motion-reduce:transition-none"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 truncate text-base font-semibold" title={p.name}>
                      {p.name}
                    </span>
                    {p.state === "retired" && <Badge>{s.projects.retired}</Badge>}
                  </div>
                  <span className="truncate font-mono text-xs text-muted" title={p.key}>
                    {p.key}
                  </span>
                  {p.description !== null && p.description !== "" && (
                    <p className="line-clamp-2 text-sm leading-5 text-muted" title={p.description}>
                      {p.description}
                    </p>
                  )}
                  <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs text-muted">
                    <span>{s.projects.definitionVersion(p.definitionVersion)}</span>
                    <Time at={p.updatedAt} text={s.projects.updated} />
                  </div>
                </div>
                <span className="pt-1 text-muted group-hover:text-fg">
                  <ChevronRightIcon />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function NewProjectSheet({ trigger }: { trigger: ReactElement }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setKey("");
      setName("");
      setDescription("");
      setError(undefined);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const made = await admin.createProject({ key: key.trim(), name: name.trim(), ...(description.trim() !== "" ? { description: description.trim() } : {}) });
      setOpen(false);
      toast(s.projects.created(made.name));
      navigate(projectPath(made.key));
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const keyError = error !== undefined && (error.code === "invalid_key" || error.code === "already_exists") ? `${error.message} ${error.hint ?? ""}` : undefined;
  const nameError = error?.code === "invalid_definition" ? `${error.message} ${error.hint ?? ""}` : undefined;
  const other = error !== undefined && keyError === undefined && nameError === undefined;

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.projects.sheetTitle} description={s.projects.sheetDescription}>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <Field label={s.projects.key} help={s.projects.keyHelp} error={keyError}>
            <Input className="font-mono" autoCapitalize="none" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
          <Field label={s.projects.name} help={s.projects.nameHelp} error={nameError}>
            <Input autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={s.projects.description} optional>
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          {other && <ErrorText error={error} />}
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {s.common.create}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}
