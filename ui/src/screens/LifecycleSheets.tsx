import { useState, type FormEvent, type ReactElement } from "react";
import { admin, toApiError, type ApiError, type Definitions, type PreferenceDetail } from "../api.js";
import { Button } from "../components/Button.js";
import { ErrorText } from "../components/ErrorState.js";
import { DateInput, Field, Input, Select } from "../components/Field.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { useToast } from "../components/Toast.js";
import { endOfDay, errorLines, todayInput } from "../definition.js";
import { s } from "../strings.js";
import { useFocusFirstError } from "./PreferenceSheets.js";

/** Where a rename error goes: the new key, the end date, or above the buttons. */
export function renameErrorField(err: ApiError): "newKey" | "endsAt" | "form" {
  if (err.code === "invalid_key" || err.code === "key_in_use" || err.code === "alias_live" || err.code === "already_exists") return "newKey";
  // `call()` writes the message as a sentence, so its first letter may be upper case.
  if (err.code === "invalid_request" && /endsat/i.test(err.message)) return "endsAt";
  if (err.code === "invalid_request" && /new key is the old key/i.test(err.message)) return "newKey";
  return "form";
}

/** The new key and the end date of the old key's alias: the fields of a segment rename and a preference rename. */
export function RenameFields({
  newKey,
  onNewKey,
  endsOn,
  onEndsOn,
  error,
}: {
  newKey: string;
  onNewKey: (value: string) => void;
  endsOn: string;
  onEndsOn: (value: string) => void;
  error: ApiError | undefined;
}) {
  const at = error === undefined ? undefined : renameErrorField(error);
  return (
    <>
      <Field label={s.rename.newKey} help={s.rename.newKeyHelp} error={at === "newKey" && error !== undefined ? errorLines(error) : undefined}>
        <Input className="font-mono" autoCapitalize="none" autoComplete="off" spellCheck={false} value={newKey} onChange={(e) => onNewKey(e.target.value)} />
      </Field>
      <Field label={s.rename.aliasEnds} optional help={s.rename.aliasEndsHelp} error={at === "endsAt" && error !== undefined ? errorLines(error) : undefined}>
        <DateInput min={todayInput()} value={endsOn} onChange={(e) => onEndsOn(e.target.value)} />
      </Field>
      {error !== undefined && at === "form" && <ErrorText error={error} />}
    </>
  );
}

/** Renames a preference. The old key stays as an alias. `onRenamed` gets the new key: the page moves to its address. */
export function RenamePreferenceSheet({
  projectKey,
  detail,
  trigger,
  onRenamed,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  trigger: ReactElement;
  onRenamed: (newKey: string) => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [formRef, focusError] = useFocusFirstError();

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setNewKey("");
      setEndsOn("");
      setError(undefined);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const endsAt = endOfDay(endsOn);
    try {
      const renamed = await admin.renamePreference(projectKey, detail.segment, detail.key, { newKey: newKey.trim(), ...(endsAt !== undefined ? { endsAt } : {}) });
      setOpen(false);
      toast(s.detail.renamed(detail.key, renamed.key));
      onRenamed(renamed.key);
    } catch (err) {
      setError(toApiError(err));
      focusError();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.detail.renameTitle(detail.key)} description={s.detail.renameDescription}>
      <form ref={formRef} className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <RenameFields newKey={newKey} onNewKey={setNewKey} endsOn={endsOn} onEndsOn={setEndsOn} error={error} />
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {s.detail.rename}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}

/** Deprecates a public preference, with an optional sunset date and an optional replacement in the same project. */
export function DeprecateSheet({
  projectKey,
  detail,
  definitions,
  trigger,
  onDone,
}: {
  projectKey: string;
  detail: PreferenceDetail;
  definitions: Definitions | undefined;
  trigger: ReactElement;
  onDone: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [sunsetOn, setSunsetOn] = useState("");
  const [replacedBy, setReplacedBy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [formRef, focusError] = useFocusFirstError();

  // Any other preference of the project that apps can still move to.
  const candidates = (definitions?.preferences ?? []).filter((p) => p.state !== "retired" && !(p.segment === detail.segment && p.key === detail.key));

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setSunsetOn("");
      setReplacedBy("");
      setError(undefined);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const sunsetAt = endOfDay(sunsetOn);
    const [segment, key] = replacedBy === "" ? [] : replacedBy.split("/");
    try {
      await admin.move(projectKey, detail.segment, detail.key, {
        to: "deprecated",
        ...(sunsetAt !== undefined ? { sunsetAt } : {}),
        ...(segment !== undefined && key !== undefined ? { replacedBy: { segment, key } } : {}),
      });
      setOpen(false);
      toast(s.detail.deprecated(detail.key));
      onDone();
    } catch (err) {
      setError(toApiError(err));
      focusError();
    } finally {
      setBusy(false);
    }
  };

  const sunsetError = error?.code === "invalid_request" && /sunset/i.test(error.message) ? errorLines(error) : undefined;
  const replacedError = error !== undefined && sunsetError === undefined && (error.code === "preference_not_found" || /replacedby/i.test(error.message)) ? errorLines(error) : undefined;

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.detail.deprecateTitle(detail.key)} description={s.detail.deprecateDescription}>
      <form ref={formRef} className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <Field label={s.detail.sunsetField} optional help={s.detail.sunsetHelp} error={sunsetError}>
            <DateInput min={todayInput()} value={sunsetOn} onChange={(e) => setSunsetOn(e.target.value)} />
          </Field>
          <Field label={s.detail.replacedByField} optional help={s.detail.replacedByHelp} error={replacedError}>
            <Select value={replacedBy} onChange={(e) => setReplacedBy(e.target.value)} className="font-mono">
              <option value="">{s.detail.replacedByNone}</option>
              {candidates.map((p) => (
                <option key={`${p.segment}/${p.key}`} value={`${p.segment}/${p.key}`}>
                  {`${p.segment}/${p.key}`}
                </option>
              ))}
            </Select>
          </Field>
          {error !== undefined && sunsetError === undefined && replacedError === undefined && <ErrorText error={error} />}
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {s.detail.deprecate}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}
