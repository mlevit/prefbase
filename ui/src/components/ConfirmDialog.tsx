import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import { toApiError, type ApiError } from "../api.js";
import { s } from "../strings.js";
import { Button } from "./Button.js";
import { ErrorText } from "./ErrorState.js";
import { Field, Input } from "./Field.js";

/**
 * Asks before an action that is hard to undo. `onConfirm` runs while the confirm button shows a spinner. The dialog
 * closes when it resolves, and shows the error when it throws. Focus returns to `trigger`.
 */
export function ConfirmDialog({
  trigger,
  title,
  body,
  confirmLabel,
  tone = "primary",
  onConfirm,
}: {
  trigger: ReactElement;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  tone?: "primary" | "danger";
  onConfirm: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);

  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      setOpen(false);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (!next) setError(undefined);
      }}
    >
      <AlertDialog.Trigger render={trigger} />
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-150 motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <AlertDialog.Popup
          className={
            "fixed top-1/2 left-1/2 z-40 flex w-[calc(100vw-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-xl border border-border bg-surface p-5 text-fg " +
            "transition-[opacity,scale] duration-150 motion-reduce:transition-none data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          }
        >
          <div className="flex flex-col gap-2">
            <AlertDialog.Title className="text-lg leading-6 font-semibold break-words">{title}</AlertDialog.Title>
            <AlertDialog.Description className="text-sm leading-6 text-muted">{body}</AlertDialog.Description>
          </div>
          {error !== undefined && <ErrorText error={error} />}
          {/* The confirm button comes last: at the bottom on a phone, on the right from sm, and last for the Tab key. */}
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end [&>*]:w-full sm:[&>*]:w-auto">
            <AlertDialog.Close render={<Button disabled={busy}>{s.common.cancel}</Button>} />
            <Button variant={tone} busy={busy} onClick={() => void confirm()}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/**
 * Asks before a delete with no way back: the person types `confirmKey`. The danger button shows only when the typed
 * text is exactly the key, and Enter submits only then. `onConfirm` runs while the button shows a spinner. The dialog
 * closes when it resolves, and shows the error when it throws. `children` sits between the intro and the text box
 * (what the delete removes). Focus returns to `trigger` on Cancel. The project delete and the draft discard use it.
 */
export function TypedConfirmDialog({
  trigger,
  title,
  intro,
  confirmKey,
  fieldLabel,
  fieldHelp,
  confirmLabel,
  onConfirm,
  children,
}: {
  trigger: ReactElement;
  title: string;
  intro: string;
  confirmKey: string;
  fieldLabel: string;
  /** Shown under the text box until the typed text matches. */
  fieldHelp: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  // The same exact comparison as the server's.
  const matches = typed === confirmKey;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // React sends a portal's events up its own tree: without this, Enter here also submits a form under the dialog.
    e.stopPropagation();
    if (!matches || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      setOpen(false);
    } catch (err) {
      setError(toApiError(err));
    } finally {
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
              <AlertDialog.Title className="text-lg leading-6 font-semibold break-words">{title}</AlertDialog.Title>
              <AlertDialog.Description className="text-sm leading-6 text-muted">{intro}</AlertDialog.Description>
            </div>
            {children}
            <Field label={fieldLabel} help={matches ? undefined : fieldHelp}>
              <Input className="font-mono" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
            </Field>
            {error !== undefined && <ErrorText error={error} />}
            {/* The danger button comes last: at the bottom on a phone, on the right from sm, and last for the Tab key. */}
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end [&>*]:w-full sm:[&>*]:w-auto">
              <AlertDialog.Close render={<Button disabled={busy}>{s.common.cancel}</Button>} />
              {matches && (
                <Button type="submit" variant="danger" busy={busy}>
                  {confirmLabel}
                </Button>
              )}
            </div>
          </form>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
