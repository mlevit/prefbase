import { useState, type FormEvent } from "react";
import { admin, toApiError, type ApiError } from "../api.js";
import { Button, buttonClass } from "../components/Button.js";
import { ErrorText } from "../components/ErrorState.js";
import { Field, Input } from "../components/Field.js";
import { CenteredCard } from "../components/Layout.js";
import { Link, navigate } from "../router.js";
import { useSession } from "../session.js";
import { s } from "../strings.js";

/** Sign in with a user name and password. After sign-in the app shows the page that was asked for. */
export function SignInScreen({ ended, onSignInPage }: { ended: boolean; onSignInPage: boolean }) {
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
      const me = await admin.login(username, password);
      if (onSignInPage) navigate("/", { replace: true });
      session.signedIn(me);
    } catch (err) {
      setError(toApiError(err));
      setBusy(false);
    }
  };

  return (
    <CenteredCard>
      <title>{`${s.signIn.title} · ${s.app.name}`}</title>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl leading-7 font-semibold">{s.signIn.title}</h1>
        <p className="text-sm leading-6 text-muted">{ended ? s.errors.sessionEnded : s.signIn.intro}</p>
      </div>
      <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
        <Field label={s.signIn.username}>
          <Input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
        <Field label={s.signIn.password}>
          <Input name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        {error !== undefined && <ErrorText error={error} />}
        <Button type="submit" variant="primary" busy={busy} className="w-full">
          {s.signIn.submit}
        </Button>
      </form>
    </CenteredCard>
  );
}

/** What /sign-in and /setup show to someone who is already signed in. */
export function AlreadySignedIn({ name, viaProxy }: { name: string; viaProxy: boolean }) {
  return (
    <CenteredCard>
      <title>{`${s.signIn.alreadyTitle} · ${s.app.name}`}</title>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl leading-7 font-semibold">{s.signIn.alreadyTitle}</h1>
        <p className="text-sm leading-6 text-muted">{viaProxy ? s.signIn.alreadyProxy(name) : s.signIn.alreadySession(name)}</p>
      </div>
      <Link to="/" className={buttonClass("primary", "md", "w-full")}>
        {s.signIn.continue}
      </Link>
    </CenteredCard>
  );
}
