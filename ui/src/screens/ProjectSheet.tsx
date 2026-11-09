import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { admin, toApiError, useGet, type ApiError, type DeletePreview, type ProjectInfo } from "../api.js";
import { Banner } from "../components/Banner.js";
import { Button } from "../components/Button.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorText } from "../components/ErrorState.js";
import { Field, Input, Textarea } from "../components/Field.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { Spinner } from "../components/Spinner.js";
import { useToast } from "../components/Toast.js";
import { navigate } from "../router.js";
import { s } from "../strings.js";

/**
 * Edits a project's name and description, retires it and deletes it. Retire shows only when every preference is
 * retired (`allRetired`), because the server refuses it otherwise. Delete shows always.
 */
export function ProjectSheet({ project, allRetired, trigger, onChanged }: { project: ProjectInfo; allRetired: boolean; trigger: ReactElement; onChanged: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [unchanged, setUnchanged] = useState(false);

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setName(project.name);
      setDescription(project.description ?? "");
      setError(undefined);
      setUnchanged(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setUnchanged(false);
    const input: { name?: string; description?: string | null } = {};
    if (name.trim() !== project.name) input.name = name.trim();
    if (description.trim() !== (project.description ?? "")) input.description = description.trim() === "" ? null : description.trim();
    if (Object.keys(input).length === 0) {
      setUnchanged(true);
      return;
    }
    setBusy(true);
    try {
      const saved = await admin.updateProject(project.key, input);
      setOpen(false);
      toast(s.project.saved(saved.name));
      onChanged();
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const nameError = error?.code === "invalid_definition" && /name/i.test(error.message) ? `${error.message} ${error.hint ?? ""}`.trim() : undefined;

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.project.editTitle} description={s.project.editDescription}>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <Field label={s.projects.name} help={s.projects.nameHelp} error={nameError}>
            <Input autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={s.projects.description} optional>
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          {unchanged && (
            <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
              {s.detail.nothingChanged}
            </p>
          )}
          {error !== undefined && nameError === undefined && <ErrorText error={error} />}
          <section className="flex flex-col gap-3 border-t border-border pt-5" aria-label={s.project.retireHeading}>
            <h3 className="text-base font-semibold">{s.project.retireHeading}</h3>
            <p className="text-sm leading-6 text-muted">{s.project.retireBody}</p>
            {allRetired ? (
              <div>
                <ConfirmDialog
                  trigger={<Button variant="danger">{s.project.retire}</Button>}
                  title={s.project.retireTitle(project.name)}
                  body={s.project.retireConfirmBody}
                  confirmLabel={s.project.retire}
                  tone="danger"
                  onConfirm={async () => {
                    await admin.retireProject(project.key);
                    setOpen(false);
                    toast(s.project.retiredToast(project.name));
                    onChanged();
                  }}
                />
              </div>
            ) : (
              <p className="text-sm leading-6">{s.project.retireNeedsRetired}</p>
            )}
          </section>
          <section className="flex flex-col gap-3 border-t border-border pt-5" aria-label={s.project.deleteHeading}>
            <h3 className="text-base font-semibold">{s.project.deleteHeading}</h3>
            <p className="text-sm leading-6 text-muted">{s.project.deleteBody}</p>
            <div>
              <DeleteProjectDialog project={project} trigger={<Button variant="danger">{s.project.delete}</Button>} />
            </div>
          </section>
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {s.common.save}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}

/**
 * Asks before a project delete, for an active or a retired project. When it opens, it loads what the delete removes,
 * what stays, and whether an app used the project within the last day. Delete shows only when the typed text is the
 * project key, and Enter submits only then. After the delete, and on a 404 (deleted elsewhere), it goes home with a
 * toast. Focus returns to `trigger` on Cancel.
 */
export function DeleteProjectDialog({ project, trigger }: { project: ProjectInfo; trigger: ReactElement }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  // The same exact comparison as the server's.
  const matches = typed === project.key;

  const goHome = (message: string) => {
    setOpen(false);
    toast(message);
    navigate("/", { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // React sends a portal's events up its own tree: without this, Enter here also submits the Edit sheet's form.
    e.stopPropagation();
    if (!matches || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const done = await admin.deleteProject(project.key, typed);
      goHome(s.project.deletedToast(done.name));
    } catch (err) {
      const failed = toApiError(err);
      if (failed.status === 404) {
        goHome(s.project.deletedElsewhere(project.key));
        return;
      }
      setError(failed);
      setBusy(false);
    }
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (next) {
          setTyped("");
          setError(undefined);
        }
      }}
    >
      <AlertDialog.Trigger render={trigger} />
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-150 motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <AlertDialog.Popup
          data-scroll
          className={
            "fixed top-1/2 left-1/2 z-40 flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl border border-border bg-surface p-5 text-fg " +
            "transition-[opacity,scale] duration-150 motion-reduce:transition-none data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          }
        >
          <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
            <div className="flex flex-col gap-2">
              <AlertDialog.Title className="text-lg leading-6 font-semibold break-words">{s.project.deleteTitle(project.name)}</AlertDialog.Title>
              <AlertDialog.Description className="text-sm leading-6 text-muted">{s.project.deleteIntro}</AlertDialog.Description>
            </div>
            <DeleteSummary projectKey={project.key} onGone={() => goHome(s.project.deletedElsewhere(project.key))} />
            <Field label={s.project.deleteConfirmLabel(project.key)} help={matches ? undefined : s.project.deleteConfirmHelp}>
              <Input
                className="font-mono"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </Field>
            {error !== undefined && <ErrorText error={error} />}
            {/* Delete comes last: at the bottom on a phone, on the right from sm, and last for the Tab key. */}
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end [&>*]:w-full sm:[&>*]:w-auto">
              <AlertDialog.Close render={<Button disabled={busy}>{s.common.cancel}</Button>} />
              {matches && (
                <Button type="submit" variant="danger" busy={busy}>
                  {s.project.delete}
                </Button>
              )}
            </div>
          </form>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/** What the delete removes and keeps, from the server's preview, with a warning when an app used the project lately. */
function DeleteSummary({ projectKey, onGone }: { projectKey: string; onGone: () => void }) {
  const preview = useGet<DeletePreview>(admin.deletePreviewPath(projectKey));
  const gone = preview.error?.status === 404;
  const left = useRef(false);
  useEffect(() => {
    if (gone && !left.current) {
      left.current = true;
      onGone();
    }
  }, [gone, onGone]);

  if (preview.error !== undefined) {
    return (
      <div className="flex flex-col items-start gap-2">
        <ErrorText error={preview.error} />
        <Button size="sm" onClick={preview.reload}>
          {s.common.retry}
        </Button>
      </div>
    );
  }
  if (preview.data === undefined) {
    return (
      <p className="flex items-center gap-2 text-sm leading-6 text-muted" role="status">
        <Spinner size="sm" />
        {s.project.deleteCounting}
      </p>
    );
  }
  const { removes, tokensUsedRecently } = preview.data;
  const c = s.project.deleteCounts;
  const parts = (["segments", "preferences", "users", "values", "tokens"] as const).filter((k) => removes[k] > 0).map((k) => c[k](removes[k]));
  return (
    <div className="flex flex-col gap-3">
      {tokensUsedRecently > 0 && (
        <Banner tone="warning" title={s.project.deleteRecentTitle}>
          {s.project.deleteRecentBody(tokensUsedRecently)}
        </Banner>
      )}
      <p className="text-sm leading-6">{s.project.deleteRemoves(parts)}</p>
      <p className="text-sm leading-6 text-muted">{s.project.deleteKeeps}</p>
    </div>
  );
}
