import { CSPProvider } from "@base-ui/react/csp-provider";
import { Component, lazy, Suspense, type ReactNode } from "react";
import { ApiError } from "./api.js";
import { buttonClass } from "./components/Button.js";
import { ErrorState } from "./components/ErrorState.js";
import { CenteredCard, Layout, PageHeader } from "./components/Layout.js";
import { PageSpinner } from "./components/Spinner.js";
import { ToastProvider } from "./components/Toast.js";
import { Link, routeOf, useLocation, type Route } from "./router.js";
import { SessionProvider, useSession } from "./session.js";
import { s } from "./strings.js";

// Each screen is its own chunk, so the first load fetches only the app shell and the screen it opens.
const ProjectsScreen = lazy(() => import("./screens/Projects.js").then((m) => ({ default: m.ProjectsScreen })));
const ProjectScreen = lazy(() => import("./screens/Project.js").then((m) => ({ default: m.ProjectScreen })));
const PreferenceScreen = lazy(() => import("./screens/PreferenceScreen.js").then((m) => ({ default: m.PreferenceScreen })));
const UserScreen = lazy(() => import("./screens/UserScreen.js").then((m) => ({ default: m.UserScreen })));
const AdminTokensScreen = lazy(() => import("./screens/AdminTokens.js").then((m) => ({ default: m.AdminTokensScreen })));
const AuditScreen = lazy(() => import("./screens/Audit.js").then((m) => ({ default: m.AuditScreen })));
const SetupScreen = lazy(() => import("./screens/Setup.js").then((m) => ({ default: m.SetupScreen })));
const SignInScreen = lazy(() => import("./screens/SignIn.js").then((m) => ({ default: m.SignInScreen })));
const AlreadySignedIn = lazy(() => import("./screens/SignIn.js").then((m) => ({ default: m.AlreadySignedIn })));

/**
 * The app. CSPProvider turns off the inline <style> tags that some Base UI parts add: the server's
 * Content-Security-Policy allows styles from files only.
 */
export function App() {
  return (
    <CSPProvider disableStyleElements>
      <ToastProvider>
        <SessionProvider>
          <Shell />
        </SessionProvider>
      </ToastProvider>
    </CSPProvider>
  );
}

/**
 * Shows an error with Reload when a screen's code does not load (the server stopped, or a new version replaced the
 * files). `resetKey` is the address: another page renders afresh. React.lazy keeps a failed import, so the same
 * screen needs the Reload.
 */
class ScreenBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: unknown; key: string }> {
  override state = { error: undefined as unknown, key: this.props.resetKey };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey: string }, state: { error: unknown; key: string }) {
    return props.resetKey === state.key ? null : { error: undefined, key: props.resetKey };
  }

  override render() {
    if (this.state.error === undefined) return this.props.children;
    return <ErrorState error={new ApiError(0, "client", s.errors.screenFailed, s.errors.screenFailedHint)} onRetry={() => window.location.reload()} retryLabel={s.errors.reload} />;
  }
}

function Shell() {
  const session = useSession();
  const path = useLocation();
  const route = routeOf(path);
  const state = session.state;

  switch (state.status) {
    case "loading":
      return <PageSpinner />;
    case "error":
      return (
        <CenteredCard>
          <ErrorState error={state.error} onRetry={session.retry} />
        </CenteredCard>
      );
    case "forbidden":
      return (
        <CenteredCard>
          <ErrorState error={state.error} title={s.errors.forbiddenTitle} />
        </CenteredCard>
      );
    case "signedOut":
      // While setup is open no admin exists, so the setup form is the only way in, whatever the address.
      return (
        <ScreenBoundary resetKey={path}>
          <Suspense fallback={<PageSpinner />}>{state.setupOpen ? <SetupScreen /> : <SignInScreen ended={state.ended} onSignInPage={route.name === "signIn"} />}</Suspense>
        </ScreenBoundary>
      );
    case "signedIn":
      if (route.name === "signIn" || route.name === "setup") {
        return (
          <ScreenBoundary resetKey={path}>
            <Suspense fallback={<PageSpinner />}>
              <AlreadySignedIn name={state.me.name} viaProxy={state.me.method === "proxy"} />
            </Suspense>
          </ScreenBoundary>
        );
      }
      return (
        <Layout
          focusKey={
            route.name === "project"
              ? `project:${route.key}`
              : route.name === "preference"
                ? `preference:${route.key}/${route.segment}/${route.pref}`
                : route.name === "user"
                  ? `user:${route.key}/${route.user}`
                  : route.name
          }
        >
          <ScreenBoundary resetKey={path}>
            <Suspense fallback={<PageSpinner />}>
              <Screen route={route} />
            </Suspense>
          </ScreenBoundary>
        </Layout>
      );
  }
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case "projects":
      return <ProjectsScreen />;
    case "project":
      return <ProjectScreen key={route.key} projectKey={route.key} tab={route.tab} />;
    case "preference":
      return <PreferenceScreen key={`${route.key}/${route.segment}/${route.pref}`} projectKey={route.key} segment={route.segment} pref={route.pref} />;
    case "user":
      return <UserScreen key={`${route.key}/${route.user}`} projectKey={route.key} userId={route.user} />;
    case "adminTokens":
      return <AdminTokensScreen />;
    case "audit":
      return <AuditScreen />;
    default:
      return (
        <>
          <title>{`${s.errors.notFound} · ${s.app.name}`}</title>
          <PageHeader title={s.errors.notFound} intro={s.errors.notFoundHint} />
          <div>
            <Link to="/" className={buttonClass("secondary")}>
              {s.errors.backToProjects}
            </Link>
          </div>
        </>
      );
  }
}
