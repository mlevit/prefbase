import { useId, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import { admin, toApiError, type ApiError, type Definitions } from "../api.js";
import { Button } from "../components/Button.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorText } from "../components/ErrorState.js";
import { Field, Select, Textarea } from "../components/Field.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { useToast } from "../components/Toast.js";
import { endOfDay } from "../definition.js";
import { s } from "../strings.js";
import { RenameFields } from "./LifecycleSheets.js";

export type SegmentRow = Definitions["segments"][number] & { retired: boolean };

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4 border-t border-border pt-5 first:border-t-0 first:pt-0">
      <h3 id={id} className="text-base font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * One segment's changes: its description and place, a rename, and retire or restore. A retired segment shows only
 * Restore. Retire shows only when every preference of the segment is retired, because the server refuses it otherwise.
 */
export function SegmentSheet({
  projectKey,
  segment,
  count,
  allRetired,
  trigger,
  onChanged,
}: {
  projectKey: string;
  segment: SegmentRow;
  /** How many segments the project has: the places to choose from. */
  count: number;
  /** Whether every preference of the segment is retired. */
  allRetired: boolean;
  trigger: ReactElement;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [position, setPosition] = useState(0);
  const [newKey, setNewKey] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [busy, setBusy] = useState<"details" | "rename" | undefined>(undefined);
  const [detailsError, setDetailsError] = useState<ApiError | undefined>(undefined);
  const [unchanged, setUnchanged] = useState(false);
  const [renameError, setRenameError] = useState<ApiError | undefined>(undefined);

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setDescription(segment.description ?? "");
      setPosition(segment.position);
      setNewKey("");
      setEndsOn("");
      setDetailsError(undefined);
      setRenameError(undefined);
      setUnchanged(false);
    }
  };
  const finish = (message: string) => {
    setOpen(false);
    toast(message);
    onChanged();
  };

  const saveDetails = async (e: FormEvent) => {
    e.preventDefault();
    setDetailsError(undefined);
    setUnchanged(false);
    const text = description.trim();
    const input: { description?: string | null; position?: number } = {};
    if (text !== (segment.description ?? "")) input.description = text === "" ? null : text;
    if (position !== segment.position) input.position = position;
    if (Object.keys(input).length === 0) {
      setUnchanged(true);
      return;
    }
    setBusy("details");
    try {
      await admin.updateSegment(projectKey, segment.key, input);
      finish(s.segments.saved(segment.key));
    } catch (err) {
      setDetailsError(toApiError(err));
    } finally {
      setBusy(undefined);
    }
  };

  const rename = async (e: FormEvent) => {
    e.preventDefault();
    setRenameError(undefined);
    setBusy("rename");
    const endsAt = endOfDay(endsOn);
    try {
      const renamed = await admin.renameSegment(projectKey, segment.key, { newKey: newKey.trim(), ...(endsAt !== undefined ? { endsAt } : {}) });
      finish(s.segments.renamed(segment.key, renamed.key));
    } catch (err) {
      setRenameError(toApiError(err));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.segments.title(segment.key)} description={segment.retired ? s.segments.restoreBody : s.segments.sheetDescription}>
      <div className="flex min-h-0 flex-1 flex-col">
        <SheetBody>
          {segment.retired ? (
            <Part title={s.segments.restoreHeading}>
              <div>
                <ConfirmDialog
                  trigger={<Button variant="primary">{s.segments.restore}</Button>}
                  title={s.segments.restoreTitle(segment.key)}
                  body={s.segments.restoreBody}
                  confirmLabel={s.segments.restore}
                  onConfirm={async () => {
                    await admin.restoreSegment(projectKey, segment.key);
                    finish(s.segments.restoredToast(segment.key));
                  }}
                />
              </div>
            </Part>
          ) : (
            <>
              <Part title={s.segments.details}>
                <form className="flex flex-col gap-4" onSubmit={(e) => void saveDetails(e)} noValidate>
                  <Field label={s.segments.description} optional>
                    <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
                  </Field>
                  <Field label={s.segments.place}>
                    <Select value={position} onChange={(e) => setPosition(Number(e.target.value))}>
                      {Array.from({ length: count }, (_, i) => (
                        <option key={i} value={i}>
                          {s.segments.placeOption(i + 1, count)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  {unchanged && (
                    <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
                      {s.detail.nothingChanged}
                    </p>
                  )}
                  {detailsError !== undefined && <ErrorText error={detailsError} />}
                  <div>
                    <Button type="submit" busy={busy === "details"}>
                      {s.segments.save}
                    </Button>
                  </div>
                </form>
              </Part>
              <Part title={s.segments.renameHeading}>
                <p className="-mt-2 text-sm leading-6 text-muted">{s.segments.renameBody}</p>
                <form className="flex flex-col gap-4" onSubmit={(e) => void rename(e)} noValidate>
                  <RenameFields newKey={newKey} onNewKey={setNewKey} endsOn={endsOn} onEndsOn={setEndsOn} error={renameError} />
                  <div>
                    <Button type="submit" busy={busy === "rename"}>
                      {s.segments.rename}
                    </Button>
                  </div>
                </form>
              </Part>
              <Part title={s.segments.retireHeading}>
                <p className="-mt-2 text-sm leading-6 text-muted">{allRetired ? s.segments.retireBody : s.segments.retireNeedsRetired}</p>
                {allRetired && (
                  <div>
                    <ConfirmDialog
                      trigger={<Button variant="danger">{s.segments.retire}</Button>}
                      title={s.segments.retireTitle(segment.key)}
                      body={s.segments.retireConfirmBody}
                      confirmLabel={s.segments.retire}
                      tone="danger"
                      onConfirm={async () => {
                        await admin.retireSegment(projectKey, segment.key);
                        finish(s.segments.retiredToast(segment.key));
                      }}
                    />
                  </div>
                )}
              </Part>
            </>
          )}
        </SheetBody>
        <SheetFooter>
          <SheetCancel>{s.common.close}</SheetCancel>
        </SheetFooter>
      </div>
    </Sheet>
  );
}
