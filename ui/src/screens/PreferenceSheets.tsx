import { lazy, Suspense, useEffect, useId, useRef, useState, type FormEvent, type ReactElement, type ReactNode, type RefObject } from "react";
import {
  admin,
  mayPublishFunctions,
  toApiError,
  type ApiError,
  type FunctionKind,
  type FunctionTest,
  type PreferenceDefinition,
  type PreferenceDetail,
  type PreferenceType,
  type ScalarType,
  type Scope,
} from "../api.js";
import { Button } from "../components/Button.js";
import { ErrorText } from "../components/ErrorState.js";
import { CONTROL, CONTROL_HEIGHT, Field, Input, PlainSelect, Select, Textarea } from "../components/Field.js";
import { PlusIcon, TrashIcon } from "../components/icons.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { Skeleton } from "../components/Spinner.js";
import { Switch } from "../components/Switch.js";
import { useToast } from "../components/Toast.js";
import { ValueInput } from "../components/Value.js";
import {
  buildDefinition,
  emptyForm,
  enumApplies,
  enumLines,
  errorLines,
  fieldOfError,
  fixedIsEnum,
  formFromDefinition,
  isCollection,
  keyError,
  patchOf,
  retype,
  ruleTarget,
  switchDefaultMode,
  switchOptionsMode,
  type FieldErrors,
  type FormField,
  type PreferenceForm,
} from "../definition.js";
import { useMe } from "../session.js";
import { s } from "../strings.js";

// The code editor and the test run load only when a part of the form comes from a function.
const FunctionEditor = lazy(() => import("./Functions.js").then((m) => ({ default: m.FunctionEditor })));

/** Where a test run of the form's code goes: the saved preference in the Edit sheet, or the segment and the typed key in the New sheet. */
export interface TestTarget {
  /**
   * The definition that the form holds now, for a test of this function: the server checks a result against it. A form
   * that does not build (a number that does not parse, or in the New sheet a missing key) shows each error at its field
   * and gives undefined, so no test runs.
   */
  definitionOf: (form: PreferenceForm, kind: FunctionKind) => PreferenceDefinition | undefined;
  /** Sends the test run to the server. */
  send: (input: { kind: FunctionKind; source: string; definition: PreferenceDefinition }) => Promise<FunctionTest>;
}

const TYPES: PreferenceType[] = ["string", "int", "double", "bool", "list", "map"];
const ELEMENTS: (ScalarType | "object")[] = ["string", "int", "double", "bool", "object"];
const SCALARS: ScalarType[] = ["string", "int", "double", "bool"];

/** After a failed submit, focus moves to the first field that has an error. */
export function useFocusFirstError(): [RefObject<HTMLFormElement | null>, () => void] {
  const form = useRef<HTMLFormElement>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (attempt === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempt]);
  return [form, () => setAttempt((n) => n + 1)];
}

export function NewSegmentSheet({ projectKey, trigger, onCreated }: { projectKey: string; trigger: ReactElement; onCreated: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [scope, setScope] = useState<Scope>("user");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [formRef, focusError] = useFocusFirstError();

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setKey("");
      setScope("user");
      setDescription("");
      setError(undefined);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await admin.createSegment(projectKey, { key: key.trim(), scope, ...(description.trim() !== "" ? { description: description.trim() } : {}) });
      setOpen(false);
      toast(s.segmentSheet.created(key.trim()));
      onCreated();
    } catch (err) {
      setError(toApiError(err));
      focusError();
    } finally {
      setBusy(false);
    }
  };

  const keyError = error !== undefined && (error.code === "invalid_key" || error.code === "already_exists") ? errorLines(error) : undefined;

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.segmentSheet.title} description={s.segmentSheet.description}>
      <form ref={formRef} className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <Field label={s.segmentSheet.key} help={s.segmentSheet.keyHelp} error={keyError}>
            <Input className="font-mono" autoCapitalize="none" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-medium">{s.segmentSheet.scope}</legend>
            {(["user", "project"] as const).map((value) => (
              <label key={value} className="flex min-h-9 cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-1.5 has-checked:border-accent has-checked:bg-accent-soft pointer-coarse:min-h-11">
                <input type="radio" name="scope" value={value} checked={scope === value} onChange={() => setScope(value)} className="size-4 accent-accent" />
                <span className="text-sm">{value === "user" ? s.segmentSheet.scopeUser : s.segmentSheet.scopeProject}</span>
              </label>
            ))}
          </fieldset>
          <Field label={s.segmentSheet.descriptionLabel} optional>
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          {error !== undefined && keyError === undefined && <ErrorText error={error} />}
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

/**
 * Where each error goes. A check the form made shows at its field. A server error shows at the field it is about when
 * that field is on screen, and above the buttons otherwise (`serverField` is then "form").
 */
function fieldErrors(form: PreferenceForm, errors: FieldErrors, serverError: ApiError | undefined, extra: FormField[]) {
  const target = ruleTarget(form);
  const collection = isCollection(form.type);
  const visible = new Set<FormField>(["type", "description", ...extra]);
  const show = (...fields: FormField[]) => fields.forEach((f) => visible.add(f));
  if (collection) show("element", "maxItems");
  if (collection && form.element === "object") show("fields");
  if (target === "int" || target === "double") show("min", "max");
  if (target === "string") show("pattern", "maxLength");
  if (enumApplies(form)) show("enum");
  if (!(form.nullable && form.nullDefault)) show("default");
  if (form.optionsOn) show("optionsSource", "optionsTtl", "fallback");
  if (form.defaultFnOn) show("defaultSource", "defaultTtl");
  const mapped = serverError === undefined ? undefined : fieldOfError(serverError);
  const serverField = mapped !== undefined && mapped !== "form" && !visible.has(mapped) ? "form" : mapped;
  const errorAt = (field: FormField) => errors[field] ?? (serverField === field && serverError !== undefined ? errorLines(serverError) : undefined);
  return { serverField, errorAt };
}

/** The fields of a definition, from its type to its description: the same in the New and the Edit sheet. */
function DefinitionFields({
  form,
  setForm,
  errors,
  errorAt,
  test,
}: {
  form: PreferenceForm;
  setForm: (update: (f: PreferenceForm) => PreferenceForm) => void;
  errors: FieldErrors;
  errorAt: (field: FormField) => string | undefined;
  /** Where a test run of the form's code goes. */
  test: TestTarget;
}) {
  const set =<K extends keyof PreferenceForm>(name: K, value: PreferenceForm[K]) => setForm((f) => ({ ...f, [name]: value }));
  const setType = (type: PreferenceType) => setForm((f) => retype(f, { type, defaultText: type === "list" ? "[]" : type === "map" ? "{}" : "", defaultBool: false }));

  const me = useMe();
  const target = ruleTarget(form);
  const collection = isCollection(form.type);
  const withOptions = form.optionsOn;
  const choices = !collection && enumApplies(form) ? enumLines(form.enumText).map((value) => ({ value })) : [];
  const hasRules = target !== null || collection;
  // Every type may have both functions. The choice of fixed or function shows when the admin may publish code.
  const fnAllowed = mayPublishFunctions(me);
  // The fixed choice of the allowed values is a list (enum), or no limit where the type has no list.
  const listed = fixedIsEnum(form);
  const nullDefault = form.nullable && form.nullDefault;
  const defaultHelp = collection ? s.prefSheet.defaultJsonHelp(form.type as "list" | "map") : s.prefSheet.defaultHelp;

  const editor = (kind: FunctionKind, withHelp: boolean) => (
    <Suspense fallback={<Skeleton rows={3} />}>
      <FunctionEditor kind={kind} form={form} setForm={setForm} errorAt={errorAt} withHelp={withHelp} test={test} />
    </Suspense>
  );
  // A map's enum constrains its entries' values, so its label differs from the "Allowed keys" of its options.
  const enumField = (hideLabel: boolean) => (
    <Field
      label={form.type === "map" ? s.prefSheet.mapEnum : s.prefSheet.allowed(form.type)}
      hideLabel={hideLabel}
      optional
      help={form.type === "map" ? s.prefSheet.mapEnumHelp : s.prefSheet.enumHelp}
      error={errorAt("enum")}
    >
      <Textarea rows={3} className="font-mono" autoCapitalize="none" spellCheck={false} value={form.enumText} onChange={(e) => set("enumText", e.target.value)} />
    </Field>
  );
  const defaultField = (label: string, hideLabel: boolean, help: string) => (
    <ValueInput
      type={form.type}
      choices={choices}
      choose={s.prefSheet.defaultChoose}
      label={label}
      hideLabel={hideLabel}
      help={help}
      error={errorAt("default")}
      text={form.defaultText}
      onText={(v) => set("defaultText", v)}
      bool={form.defaultBool}
      onBool={(v) => set("defaultBool", v)}
    />
  );

  return (
    <>
      <Field label={s.prefSheet.type} error={errorAt("type")}>
        <Select value={form.type} onChange={(e) => setType(e.target.value as PreferenceType)}>
          {TYPES.map((t) => (
            <option key={t} value={t}>
              {s.prefSheet.types[t]}
            </option>
          ))}
        </Select>
      </Field>

      {collection && (
        <Field label={s.prefSheet.element} error={errorAt("element")}>
          <Select value={form.element} onChange={(e) => setForm((f) => retype(f, { element: e.target.value as PreferenceForm["element"] }))}>
            {ELEMENTS.map((t) => (
              <option key={t} value={t}>
                {s.prefSheet.elementTypes[t]}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {collection && form.element === "object" && (
        <fieldset className="flex flex-col gap-3 rounded-lg border border-border p-3">
          <legend className="px-1 text-sm font-medium">{s.prefSheet.fields}</legend>
          <p className="-mt-1 text-xs leading-5 text-muted">{s.prefSheet.fieldsHelp}</p>
          {form.fields.map((f, i) => (
            <div key={f.id} className="grid grid-cols-[1fr_auto_auto] items-center gap-2 sm:grid-cols-[1fr_7rem_auto_auto]">
              <input
                aria-label={`${s.prefSheet.fieldName} ${i + 1}`}
                placeholder={s.prefSheet.fieldName}
                aria-invalid={errors.fields !== undefined && f.name.trim() === "" ? true : undefined}
                className={`${CONTROL} ${CONTROL_HEIGHT} col-span-3 font-mono sm:col-span-1`}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={f.name}
                onChange={(e) => set("fields", form.fields.map((x) => (x.id === f.id ? { ...x, name: e.target.value } : x)))}
              />
              <PlainSelect
                aria-label={`${s.prefSheet.fieldType} ${i + 1}`}
                value={f.type}
                onChange={(e) => set("fields", form.fields.map((x) => (x.id === f.id ? { ...x, type: e.target.value as ScalarType } : x)))}
              >
                {SCALARS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </PlainSelect>
              <label className="flex min-h-9 items-center gap-2 px-1 text-sm pointer-coarse:min-h-11">
                <input
                  type="checkbox"
                  className="size-4 accent-accent"
                  checked={f.required}
                  onChange={(e) => set("fields", form.fields.map((x) => (x.id === f.id ? { ...x, required: e.target.checked } : x)))}
                />
                {s.prefSheet.fieldRequired}
              </label>
              {/* The last field cannot go: its Remove is hidden (invisible keeps the row's columns in place). */}
              <Button
                variant="ghost"
                size="icon"
                aria-label={s.prefSheet.removeField(f.name.trim())}
                className={form.fields.length === 1 ? "invisible" : ""}
                onClick={() => set("fields", form.fields.filter((x) => x.id !== f.id))}
              >
                <TrashIcon />
              </Button>
            </div>
          ))}
          {errorAt("fields") !== undefined && (
            <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
              {errorAt("fields")}
            </p>
          )}
          <div>
            <Button
              size="sm"
              onClick={() => {
                const id = Math.max(0, ...form.fields.map((x) => x.id)) + 1;
                set("fields", [...form.fields, { id, name: "", type: "string", required: false }]);
              }}
            >
              <PlusIcon />
              {s.prefSheet.addField}
            </Button>
          </div>
        </fieldset>
      )}

      {hasRules && (
        <fieldset className="flex flex-col gap-4 rounded-lg border border-border p-3">
          <legend className="px-1 text-sm font-medium">{s.prefSheet.rules}</legend>
          {(target === "int" || target === "double") && (
            <div className="grid grid-cols-2 gap-3">
              <Field label={s.prefSheet.min} optional error={errorAt("min")}>
                <Input inputMode="decimal" value={form.min} onChange={(e) => set("min", e.target.value)} />
              </Field>
              <Field label={s.prefSheet.max} optional error={errorAt("max")}>
                <Input inputMode="decimal" value={form.max} onChange={(e) => set("max", e.target.value)} />
              </Field>
            </div>
          )}
          {target === "string" && (
            <>
              <Field label={s.prefSheet.pattern} optional help={s.prefSheet.patternHelp} error={errorAt("pattern")}>
                <Input className="font-mono" autoCapitalize="none" autoComplete="off" spellCheck={false} value={form.pattern} onChange={(e) => set("pattern", e.target.value)} />
              </Field>
              <Field label={s.prefSheet.maxLength} optional help={s.prefSheet.maxLengthHelp} error={errorAt("maxLength")}>
                <Input inputMode="numeric" value={form.maxLength} onChange={(e) => set("maxLength", e.target.value)} />
              </Field>
            </>
          )}
          {collection && (
            <Field label={s.prefSheet.maxItems} optional error={errorAt("maxItems")}>
              <Input inputMode="numeric" value={form.maxItems} onChange={(e) => set("maxItems", e.target.value)} />
            </Field>
          )}
        </fieldset>
      )}

      {fnAllowed ? (
        <ModeField
          title={s.prefSheet.allowed(form.type)}
          fixed={listed ? s.prefSheet.fixedList : s.prefSheet.anyAllowed(form.type)}
          on={form.optionsOn}
          onChange={(on) => setForm((f) => switchOptionsMode(f, on))}
          optional={!form.optionsOn}
          help={s.functions.optionsHelp}
        >
          {form.optionsOn ? editor("options", true) : listed && enumField(true)}
        </ModeField>
      ) : (
        listed && enumField(false)
      )}
      {/* A map's options choose its keys and its enum its values, so a map shows both. */}
      {form.type === "map" && target !== null && enumField(false)}

      <div className="flex flex-col gap-1">
        <Switch checked={form.nullable} onChange={(v) => set("nullable", v)} label={s.prefSheet.nullable} />
        {form.nullable && <Switch checked={form.nullDefault} onChange={(v) => set("nullDefault", v)} label={s.prefSheet.nullDefault} />}
      </div>

      {fnAllowed ? (
        <ModeField title={s.prefSheet.defaultValue} fixed={s.prefSheet.fixedValue} on={form.defaultFnOn} onChange={(on) => setForm((f) => switchDefaultMode(f, on))} help={s.functions.defaultHelp}>
          {form.defaultFnOn && editor("default", !withOptions)}
          {/* A default is always required: with a function, the fixed value is what apps get when it fails. */}
          {nullDefault ? (
            <p className="text-xs leading-5 text-muted">{form.defaultFnOn ? s.functions.nullFallback : s.prefSheet.nullDefaultNote}</p>
          ) : form.defaultFnOn ? (
            defaultField(s.functions.defaultFallback, false, collection ? `${s.functions.defaultFallbackHelp} ${defaultHelp}` : s.functions.defaultFallbackHelp)
          ) : (
            // A bool's switch keeps a visible label of its own.
            defaultField(form.type === "bool" ? s.prefSheet.defaultOn : s.prefSheet.defaultValue, true, defaultHelp)
          )}
        </ModeField>
      ) : (
        !nullDefault && defaultField(s.prefSheet.defaultValue, false, defaultHelp)
      )}
      {!fnAllowed && <p className="text-sm leading-5">{s.functions.tokenOnly}</p>}

      <Field label={s.prefSheet.descriptionField} optional help={s.prefSheet.descriptionHelp} error={errorAt("description")}>
        <Textarea rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} />
      </Field>
    </>
  );
}

/**
 * A part of the form that is fixed or comes from a function (the allowed values, the default): its title, the choice
 * of the two, and the controls of the chosen one. `help` says what the function does, while it is chosen. Where the
 * admin may not publish code, the form shows the fixed control alone instead.
 */
function ModeField({
  title,
  fixed,
  on,
  onChange,
  optional = false,
  help,
  children,
}: {
  title: string;
  /** The name of the fixed choice: "Fixed list", "Fixed value", or "Any key" where a type has no fixed list. */
  fixed: string;
  on: boolean;
  onChange: (on: boolean) => void;
  optional?: boolean;
  help: string;
  children: ReactNode;
}) {
  const name = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="mb-1.5 text-sm font-medium text-fg">
        {title}
        {/* The space keeps the group's name two words apart: "Allowed values Optional". */}
        {optional && (
          <>
            {" "}
            <span className="ml-1 text-xs font-normal text-muted">{s.common.optional}</span>
          </>
        )}
      </legend>
      <div className="grid grid-cols-2 gap-2">
        {[false, true].map((value) => (
          <label
            key={String(value)}
            className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 text-sm has-checked:border-accent has-checked:bg-accent-soft pointer-coarse:min-h-11"
          >
            <input type="radio" name={name} checked={on === value} onChange={() => onChange(value)} className="size-4 shrink-0 accent-accent" />
            {value ? s.prefSheet.fromFunction : fixed}
          </label>
        ))}
      </div>
      {on && <p className="-mt-1 text-xs leading-5 text-muted">{help}</p>}
      {children}
    </fieldset>
  );
}

export function NewPreferenceSheet({
  projectKey,
  segments,
  initialSegment,
  trigger,
  onCreated,
}: {
  projectKey: string;
  segments: string[];
  initialSegment: string;
  trigger: ReactElement;
  onCreated: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<PreferenceForm>(() => emptyForm(initialSegment));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<ApiError | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [formRef, focusError] = useFocusFirstError();

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setForm(emptyForm(initialSegment));
      setErrors({});
      setServerError(undefined);
    }
  };
  const set = <K extends keyof PreferenceForm>(name: K, value: PreferenceForm[K]) => setForm((f) => ({ ...f, [name]: value }));
  const { serverField, errorAt } = fieldErrors(form, errors, serverError, ["segment", "key"]);
  // No preference exists yet, so a test run goes to the segment with the typed key and the whole definition. A
  // missing or invalid key shows at its field, as each other field error does, and nothing is sent.
  const test: TestTarget = {
    definitionOf: (f, kind) => {
      const built = buildDefinition(f, kind === "options" ? "test" : "edit");
      const key = keyError(f.key);
      const errs = key === undefined ? built.errors : { ...built.errors, key };
      setErrors(errs);
      if (built.definition === undefined || key !== undefined) {
        focusError();
        return undefined;
      }
      return built.definition;
    },
    send: (input) => admin.testNewFunction(projectKey, form.segment, { key: form.key.trim(), ...input }),
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setServerError(undefined);
    const built = buildDefinition(form);
    setErrors(built.errors);
    if (built.definition === undefined) {
      focusError();
      return;
    }
    setBusy(true);
    try {
      await admin.createPreference(projectKey, form.segment, { key: form.key.trim(), definition: built.definition });
      setOpen(false);
      toast(s.prefSheet.created(form.key.trim()));
      onCreated();
    } catch (err) {
      setServerError(toApiError(err));
      focusError();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.prefSheet.title} description={s.prefSheet.description} wide={form.optionsOn || form.defaultFnOn}>
      <form ref={formRef} className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <Field label={s.prefSheet.segment} error={errorAt("segment")}>
            <Select value={form.segment} onChange={(e) => set("segment", e.target.value)} className="font-mono">
              {segments.map((key) => (
                <option key={key} value={key}>
                  {key}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={s.prefSheet.key} help={s.prefSheet.keyHelp} error={errorAt("key")}>
            <Input className="font-mono" autoCapitalize="none" autoComplete="off" spellCheck={false} value={form.key} onChange={(e) => set("key", e.target.value)} />
          </Field>
          <DefinitionFields form={form} setForm={setForm} errors={errors} errorAt={errorAt} test={test} />
          {serverError !== undefined && serverField === "form" && <ErrorText error={serverError} />}
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {s.prefSheet.submit}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}

/**
 * Edits a public or deprecated preference. The form starts from the current definition. Saving sends only the fields
 * that changed, as a pending revision: the page then shows its class and impact, and the admin publishes it there.
 */
export function EditPreferenceSheet({ projectKey, detail, trigger, onSaved }: { projectKey: string; detail: PreferenceDetail; trigger: ReactElement; onSaved: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<PreferenceForm>(() => formFromDefinition(detail.definition, detail.segment, detail.key));
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<ApiError | undefined>(undefined);
  const [unchanged, setUnchanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formRef, focusError] = useFocusFirstError();
  const draft = detail.state === "draft";

  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setForm(formFromDefinition(detail.definition, detail.segment, detail.key));
      setNote("");
      setErrors({});
      setServerError(undefined);
      setUnchanged(false);
    }
  };
  const { serverField, errorAt } = fieldErrors(form, errors, serverError, []);
  // A test run checks the form as it is now, saved or not. The form's own errors show as they do on Save, except an
  // empty fallback in a test of the options function: that test is what fills it.
  const definitionOf = (f: PreferenceForm, kind: FunctionKind) => {
    const built = buildDefinition(f, kind === "options" ? "test" : "edit");
    setErrors(built.errors);
    if (built.definition === undefined) focusError();
    return built.definition;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setServerError(undefined);
    setUnchanged(false);
    const built = buildDefinition(form, "edit");
    setErrors(built.errors);
    if (built.definition === undefined) {
      focusError();
      return;
    }
    const patch = patchOf(detail.definition, built.definition);
    if (Object.keys(patch).length === 0) {
      setUnchanged(true);
      return;
    }
    setBusy(true);
    try {
      const input = { patch, ...(note.trim() !== "" ? { note: note.trim() } : {}) };
      // Nothing reads a draft, so it changes in place. A published preference gets a pending revision.
      if (draft) {
        await admin.updateDraft(projectKey, detail.segment, detail.key, input);
        setOpen(false);
        toast(s.detail.draftSaved(detail.key));
      } else {
        const pending = await admin.createRevision(projectKey, detail.segment, detail.key, input);
        setOpen(false);
        toast(s.detail.revisionSaved(pending.version));
      }
      onSaved();
    } catch (err) {
      setServerError(toApiError(err));
      focusError();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={s.detail.editTitle(detail.key)} description={draft ? s.detail.editDraftDescription : s.detail.editDescription} wide={form.optionsOn || form.defaultFnOn}>
      <form ref={formRef} className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
        <SheetBody>
          <DefinitionFields
            form={form}
            setForm={setForm}
            errors={errors}
            errorAt={errorAt}
            test={{ definitionOf, send: (input) => admin.testFunction(projectKey, detail.segment, detail.key, input) }}
          />
          <Field label={s.detail.noteField} optional help={s.detail.noteHelp}>
            <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {unchanged && (
            <p className="text-sm leading-5 text-danger-soft-fg" role="alert">
              {s.detail.nothingChanged}
            </p>
          )}
          {serverError !== undefined && serverField === "form" && <ErrorText error={serverError} />}
        </SheetBody>
        <SheetFooter>
          <SheetCancel />
          <Button type="submit" variant="primary" busy={busy}>
            {draft ? s.detail.saveDraft : s.detail.saveRevision}
          </Button>
        </SheetFooter>
      </form>
    </Sheet>
  );
}
