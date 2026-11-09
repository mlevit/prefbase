import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { admin, onUnauthorized, toApiError, type ApiError, type Me } from "./api.js";

/**
 * Who is signed in. The app asks `GET /api/admin/me` once at start:
 * - 200: signed in (a session cookie, or a trusted proxy that names the user).
 * - 401: signed out. Then `GET /api/admin/setup` says whether the first-admin setup is still open.
 * - 403: a proxy user who is not an admin.
 * Any later 401 signs the app out, and the sign-in screen says the session ended.
 */
export type SessionState =
  | { status: "loading" }
  | { status: "signedOut"; setupOpen: boolean; ended: boolean }
  | { status: "signedIn"; me: Me }
  | { status: "forbidden"; error: ApiError }
  | { status: "error"; error: ApiError };

interface Session {
  state: SessionState;
  signedIn: (me: Me) => void;
  signedOut: () => void;
  retry: () => void;
}

const SessionContext = createContext<Session | null>(null);

async function check(): Promise<SessionState> {
  try {
    return { status: "signedIn", me: await admin.me() };
  } catch (err) {
    const e = toApiError(err);
    if (e.status === 403) return { status: "forbidden", error: e };
    if (e.status !== 401) return { status: "error", error: e };
  }
  try {
    return { status: "signedOut", setupOpen: await admin.setupOpen(), ended: false };
  } catch (err) {
    return { status: "error", error: toApiError(err) };
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    void check().then((next) => {
      if (alive) setState(next);
    });
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    onUnauthorized(() => setState({ status: "signedOut", setupOpen: false, ended: true }));
  }, []);

  const session: Session = {
    state,
    signedIn: (me) => setState({ status: "signedIn", me }),
    signedOut: () => setState({ status: "signedOut", setupOpen: false, ended: false }),
    retry: () => {
      setState({ status: "loading" });
      setAttempt((n) => n + 1);
    },
  };
  return <SessionContext value={session}>{children}</SessionContext>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === null) throw new Error("useSession needs a SessionProvider");
  return session;
}

/** The signed-in admin. Use it only on screens that the app shows after sign-in. */
export function useMe(): Me {
  const { state } = useSession();
  if (state.status !== "signedIn") throw new Error("useMe outside a signed-in screen");
  return state.me;
}
