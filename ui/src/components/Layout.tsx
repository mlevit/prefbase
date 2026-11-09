import { Menu } from "@base-ui/react/menu";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { admin } from "../api.js";
import { Link, navigate } from "../router.js";
import { useSession } from "../session.js";
import { s } from "../strings.js";
import { applyTheme, readTheme, type ThemeChoice } from "../theme.js";
import { buttonClass } from "./Button.js";
import { CheckIcon, ChevronDownIcon } from "./icons.js";

const MENU_ITEM =
  "flex min-h-9 cursor-default items-center gap-2 rounded-md px-3 text-sm text-fg outline-none select-none pointer-coarse:min-h-11 data-highlighted:bg-surface-2";

/**
 * Set when the page changed and its heading could not take focus yet: the screen's code or data was still loading.
 * The PageHeader that mounts next takes focus, then clears it.
 */
let headingFocusPending = false;

/** The top bar and the page column. `focusKey` changes when the page changes: focus then moves to its heading. */
export function Layout({ focusKey, children }: { focusKey: string; children: ReactNode }) {
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    // While a lazy screen loads, React hides the old screen (display: none) and keeps its h1: focus() then does
    // nothing, and the next PageHeader takes focus instead.
    const h1 = main.current?.querySelector<HTMLElement>("h1");
    h1?.focus({ preventScroll: true });
    headingFocusPending = h1 === null || h1 === undefined || document.activeElement !== h1;
  }, [focusKey]);

  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">
        {s.app.skipToContent}
      </a>
      <header className="sticky top-0 z-10 border-b border-border bg-surface">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
          <Link
            to="/"
            className="-ml-1.5 flex h-11 items-center gap-2 rounded-md px-1.5 text-base font-semibold tracking-tight transition-colors hover:bg-surface-2 motion-reduce:transition-none"
            aria-label={s.app.home}
          >
            <img src="/favicon.svg" alt="" className="size-6" />
            {s.app.name}
          </Link>
          <UserMenu />
        </div>
      </header>
      <main id="main" ref={main} className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 pt-6 pb-24 sm:px-6 sm:pt-8">
        {children}
      </main>
    </div>
  );
}

function UserMenu() {
  const session = useSession();
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  if (session.state.status !== "signedIn") return null;
  const me = session.state.me;

  const signOut = async () => {
    try {
      await admin.logout();
    } finally {
      session.signedOut();
      navigate("/sign-in", { replace: true });
    }
  };

  return (
    <Menu.Root>
      {/* The name is in the button's text (shown from sm, read out at every width), so the visible label is part of
          its accessible name. The initial is drawn by CSS from data-initial, so it is not text at all. */}
      <Menu.Trigger className={buttonClass("ghost", "md", "-mr-2 max-w-[60vw] sm:max-w-xs")}>
        <span
          data-initial={me.name.slice(0, 1)}
          className="flex size-7 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-soft-fg uppercase before:content-[attr(data-initial)]"
          aria-hidden="true"
        />
        <span className="sr-only sm:not-sr-only sm:truncate">{me.name}</span>
        <span className="sr-only">{s.menu.open}</span>
        <ChevronDownIcon />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-surface p-1 text-fg outline-none transition-opacity duration-100 motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0">
            <div className="flex flex-col gap-0.5 px-3 pt-2 pb-2">
              <span className="truncate text-sm font-medium">{s.menu.signedInAs(me.name)}</span>
              {me.method === "proxy" && <span className="text-xs text-muted">{s.menu.viaProxy}</span>}
              {me.method === "token" && <span className="text-xs text-muted">{s.menu.viaToken}</span>}
            </div>
            <Menu.Separator className="my-1 h-px bg-border" />
            <Menu.Item className={MENU_ITEM} onClick={() => navigate("/admin-tokens")}>
              {s.menu.adminTokens}
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-border" />
            <Menu.RadioGroup
              value={theme}
              onValueChange={(value: ThemeChoice) => {
                setTheme(value);
                applyTheme(value);
              }}
            >
              <Menu.GroupLabel className="px-3 pt-1.5 pb-1 text-xs font-medium text-muted">{s.theme.label}</Menu.GroupLabel>
              {(["system", "light", "dark"] as const).map((choice) => (
                <Menu.RadioItem key={choice} value={choice} closeOnClick={false} className={`${MENU_ITEM} justify-between`}>
                  {s.theme[choice]}
                  <Menu.RadioItemIndicator className="text-accent">
                    <CheckIcon />
                  </Menu.RadioItemIndicator>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
            {me.method === "session" && (
              <>
                <Menu.Separator className="my-1 h-px bg-border" />
                <Menu.Item className={MENU_ITEM} onClick={() => void signOut()}>
                  {s.menu.signOut}
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** A screen's title and its actions. The heading takes focus when the page changes, also once the page has loaded. */
export function PageHeader({ title, intro, actions, eyebrow }: { title: ReactNode; intro?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!headingFocusPending) return;
    headingFocusPending = false;
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1.5">
        {eyebrow}
        <h1 ref={heading} tabIndex={-1} className="text-2xl leading-8 font-semibold tracking-tight break-words outline-none">
          {title}
        </h1>
        {intro !== undefined && <div className="text-sm leading-6 text-muted">{intro}</div>}
      </div>
      {actions !== undefined && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** The way back up, above a page's title: Projects / the project / ... Each link has a 44 px hit area on touch. */
export function Breadcrumb({ trail }: { trail: { label: string; to: string }[] }) {
  return (
    <nav aria-label={s.project.breadcrumbLabel} className="text-sm">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted">
        {trail.map((step, i) => (
          <li key={step.to} className="flex min-w-0 items-center gap-1.5">
            {i > 0 && <span aria-hidden="true">/</span>}
            <Link to={step.to} className="touch-target min-w-0 rounded-sm break-all hover:text-fg hover:underline hover:underline-offset-2">
              {step.label}
            </Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** A narrow card in the middle of the screen, for sign-in and setup. */
export function CenteredCard({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="flex min-h-dvh items-start justify-center px-4 pt-[12dvh] pb-12">
      <div className="flex w-full max-w-sm flex-col gap-6">
        <div className="flex items-center gap-2 text-base font-semibold tracking-tight">
          <img src="/favicon.svg" alt="" className="size-7" />
          {s.app.name}
        </div>
        <div className="flex flex-col gap-5 rounded-xl border border-border bg-surface p-5 sm:p-6">{children}</div>
      </div>
    </main>
  );
}
