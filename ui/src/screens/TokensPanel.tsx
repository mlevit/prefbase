import { useState, type FormEvent, type ReactElement } from "react";
import { toApiError, useGet, type ApiError, type Token, type TokenCreated } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { CopyButton } from "../components/CopyButton.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState, ErrorText } from "../components/ErrorState.js";
import { Field, Input } from "../components/Field.js";
import { PlusIcon, WarningIcon } from "../components/icons.js";
import { Sheet, SheetBody, SheetCancel, SheetFooter } from "../components/Sheet.js";
import { Skeleton } from "../components/Spinner.js";
import { Row, Table } from "../components/Table.js";
import { useToast } from "../components/Toast.js";
import { s } from "../strings.js";
import { Time } from "../components/Time.js";

/** What the create sheet asks for. `functions` is the functions scope of an admin token, false for a project token. */
type NewToken = { name: string; scope: "rw" | "ro"; functions: boolean };

/**
 * A list of tokens with create and revoke: project tokens (with a read-write or read-only scope) and admin tokens
 * (always read-write, so no scope column, but with the functions scope: a checkbox in the sheet and a badge in the
 * list). The token itself is shown once, in the sheet that created it.
 */
export function TokensPanel({
  listPath,
  withScope,
  withFunctions = false,
  canCreate,
  create,
  revoke,
  text,
}: {
  listPath: string;
  withScope: boolean;
  /** True for admin tokens: the sheet offers the functions scope, and the list marks each token that has it. */
  withFunctions?: boolean;
  /** False: the list shows, the create button does not, and `text.cannotCreate` says why. */
  canCreate: boolean;
  create: (input: NewToken) => Promise<TokenCreated>;
  revoke: (id: string) => Promise<void>;
  text: { newLabel: string; sheetTitle: string; sheetDescription: string; emptyBody: string; cannotCreate?: string };
}) {
  const tokens = useGet<Token[]>(listPath);
  const toast = useToast();
  const columns = withScope
    ? "lg:grid-cols-[minmax(0,1fr)_9rem_7.5rem_7rem_7rem_6rem]"
    : "lg:grid-cols-[minmax(0,1fr)_9rem_7rem_7rem_6rem]";

  if (tokens.error !== undefined) return <ErrorState error={tokens.error} onRetry={tokens.reload} />;
  if (tokens.data === undefined) return <Skeleton rows={3} />;

  return (
    <>
      {/* One sheet, always in the same place: it holds the new token, so it must not unmount when the list
          changes from empty to one token. */}
      {canCreate ? (
        <div className="flex sm:justify-end [&>*]:flex-1 sm:[&>*]:flex-none">
          <NewTokenSheet
            withScope={withScope}
            withFunctions={withFunctions}
            create={create}
            text={text}
            onCreated={tokens.reload}
            trigger={
              <Button variant="primary">
                <PlusIcon />
                {text.newLabel}
              </Button>
            }
          />
        </div>
      ) : (
        <p className="rounded-md bg-surface-2 px-3 py-2.5 text-sm leading-5 text-muted">{text.cannotCreate}</p>
      )}
      {tokens.data.length === 0 ? (
        <EmptyState title={s.tokens.emptyTitle} body={text.emptyBody} />
      ) : (
        <Table
          label={s.project.tabs.tokens}
          columns={columns}
          headers={[s.tokens.name, s.tokens.prefix, ...(withScope ? [s.tokens.access] : []), s.tokens.created, s.tokens.lastUsed, ""]}
        >
          {tokens.data.map((t) => {
            const revoked = t.revokedAt !== null;
            return (
              <Row
                key={t.id}
                columns={columns}
                muted={revoked}
                primary={
                  withFunctions && t.functions === true ? (
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-medium break-words">{t.name}</span>
                      <Badge tone="warning" title={s.adminTokens.functionsBadgeLabel(t.name)}>
                        {s.adminTokens.functionsBadge}
                      </Badge>
                    </span>
                  ) : (
                    <span className="text-sm font-medium break-words">{t.name}</span>
                  )
                }
                cells={[
                  // The ellipsis is drawn by CSS, so a copy of the prefix holds the prefix only.
                  { label: s.tokens.prefix, value: <span className="font-mono after:content-['…']">{t.prefix}</span> },
                  ...(withScope ? [{ label: s.tokens.access, value: t.scope === "ro" ? s.tokens.ro : s.tokens.rw }] : []),
                  { label: s.tokens.created, value: <Time at={t.createdAt} /> },
                  { label: s.tokens.lastUsed, value: t.lastUsedAt === null ? s.common.never : <Time at={t.lastUsedAt} /> },
                ]}
                actions={
                  revoked ? (
                    <Badge>{s.tokens.revoked}</Badge>
                  ) : (
                    <ConfirmDialog
                      trigger={
                        <Button size="sm" aria-label={s.tokens.revokeLabel(t.name)}>
                          {s.tokens.revoke}
                        </Button>
                      }
                      title={s.tokens.revokeTitle(t.name)}
                      body={s.tokens.revokeBody}
                      confirmLabel={s.tokens.revoke}
                      tone="danger"
                      onConfirm={async () => {
                        await revoke(t.id);
                        toast(s.tokens.revokedToast(t.name));
                        tokens.reload();
                      }}
                    />
                  )
                }
              />
            );
          })}
        </Table>
      )}
    </>
  );
}

function NewTokenSheet({
  trigger,
  withScope,
  withFunctions,
  create,
  text,
  onCreated,
}: {
  trigger: ReactElement;
  withScope: boolean;
  withFunctions: boolean;
  create: (input: NewToken) => Promise<TokenCreated>;
  text: { sheetTitle: string; sheetDescription: string };
  onCreated: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"rw" | "ro">("rw");
  // The functions scope is off until the admin ticks it, each time the sheet opens.
  const [functions, setFunctions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  // The created token lives in this state only while the sheet is open.
  const [created, setCreated] = useState<TokenCreated | undefined>(undefined);

  const change = (next: boolean) => {
    setOpen(next);
    setCreated(undefined);
    if (next) {
      setName("");
      setScope("rw");
      setFunctions(false);
      setError(undefined);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const token = await create({ name: name.trim(), scope, functions: withFunctions && functions });
      setCreated(token);
      toast(s.tokens.createdToast(token.name));
      onCreated();
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet trigger={trigger} open={open} onOpenChange={change} title={created === undefined ? text.sheetTitle : s.tokens.shownTitle} description={created === undefined ? text.sheetDescription : undefined}>
      {created === undefined ? (
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void submit(e)} noValidate>
          <SheetBody>
            <Field label={s.tokens.name} help={s.tokens.nameHelp} error={error?.code === "invalid_request" ? `${error.message} ${error.hint ?? ""}` : undefined}>
              <Input autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            {withScope && (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1.5 text-sm font-medium">{s.tokens.access}</legend>
                {(["rw", "ro"] as const).map((value) => (
                  <label
                    key={value}
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 has-checked:border-accent has-checked:bg-accent-soft"
                  >
                    <input type="radio" name="token-scope" value={value} checked={scope === value} onChange={() => setScope(value)} className="mt-0.5 size-4 accent-accent" />
                    <span className="flex flex-col gap-0.5 text-sm font-medium">
                      {value === "rw" ? s.tokens.rw : s.tokens.ro}
                      <span className="text-xs leading-5 font-normal text-muted">{value === "rw" ? s.tokens.rwHelp : s.tokens.roHelp}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {withFunctions && (
              <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 has-checked:border-accent has-checked:bg-accent-soft">
                <input
                  type="checkbox"
                  name="token-functions"
                  checked={functions}
                  onChange={(e) => setFunctions(e.target.checked)}
                  className="mt-0.5 size-4 accent-accent"
                />
                <span className="flex flex-col gap-0.5 text-sm font-medium">
                  {s.adminTokens.functions}
                  <span className="text-xs leading-5 font-normal text-muted">{s.adminTokens.functionsHelp}</span>
                </span>
              </label>
            )}
            {error !== undefined && error.code !== "invalid_request" && <ErrorText error={error} />}
          </SheetBody>
          <SheetFooter>
            <SheetCancel />
            <Button type="submit" variant="primary" busy={busy}>
              {s.tokens.createSubmit}
            </Button>
          </SheetFooter>
        </form>
      ) : (
        <>
          <SheetBody>
            <div className="flex gap-2 rounded-md bg-warning-soft px-3 py-2.5 text-sm leading-5 text-warning-soft-fg" role="alert">
              <WarningIcon />
              <p>{s.tokens.shownWarning}</p>
            </div>
            <Field label={s.tokens.shownLabel}>
              <Input readOnly className="font-mono" value={created.token} onFocus={(e) => e.currentTarget.select()} />
            </Field>
            <CopyButton text={created.token} variant="primary" />
          </SheetBody>
          <SheetFooter>
            <SheetCancel>{s.common.done}</SheetCancel>
          </SheetFooter>
        </>
      )}
    </Sheet>
  );
}
