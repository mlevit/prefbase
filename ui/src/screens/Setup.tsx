import { useState, type FormEvent } from "react";
import { admin, toApiError, type ApiError } from "../api.js";
import { Button } from "../components/Button.js";
import { ErrorText } from "../components/ErrorState.js";
import { Field, Input } from "../components/Field.js";
import { WarningIcon } from "../components/icons.js";
import { CenteredCard } from "../components/Layout.js";
import { navigate } from "../router.js";
import { useSession } from "../session.js";
import { s } from "../strings.js";

/** The first visit: make the first admin. The server answers 404 here once an admin exists. */
export function SetupScreen() {
  const session = useSession();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const me = await admin.setup(username, password);
      navigate("/", { replace: true });
      session.signedIn(me);
    } catch (err) {
      const e2 = toApiError(err);
      // Someone else finished the setup first: the sign-in screen is next.
      if (e2.status === 404) session.retry();
      setError(e2);
      setBusy(false);
    }
  };

  const fieldError = (code: string) => (error?.code === code ? `${error.message} ${error.hint ?? ""}`.trim() : undefined);
  const otherError = error !== undefined && error.code !== "invalid_username" && error.code !== "weak_password";

  return (
    <CenteredCard>
      <title>{`${s.setup.title} · ${s.app.name}`}</title>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl leading-7 font-semibold">{s.setup.title}</h1>
        <p className="text-sm leading-6 text-muted">{s.setup.intro}</p>
      </div>
      <div className="flex gap-2 rounded-md bg-warning-soft px-3 py-2.5 text-sm leading-5 text-warning-soft-fg">
        <WarningIcon />
        <p>{s.setup.warning}</p>
      </div>
      <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
        <Field label={s.setup.username} help={s.setup.usernameHelp} error={fieldError("invalid_username")}>
          <Input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
        <Field label={s.setup.password} help={s.setup.passwordHelp} error={fieldError("weak_password")}>
          <Input name="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        {otherError && <ErrorText error={error} />}
        <Button type="submit" variant="primary" busy={busy} className="w-full">
          {s.setup.submit}
        </Button>
      </form>
    </CenteredCard>
  );
}
