import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

/**
 * A small router on the History API. The server answers every non-API path with index.html, so a deep link works.
 * `routeOf` turns a path into one of the app's routes. Add a route there and in App.tsx.
 */

export const TABS = ["preferences", "users", "tokens", "audit", "definition"] as const;
export type Tab = (typeof TABS)[number];

export type Route =
  | { name: "projects" }
  | { name: "project"; key: string; tab: Tab }
  | { name: "preference"; key: string; segment: string; pref: string }
  | { name: "user"; key: string; user: string }
  | { name: "adminTokens" }
  | { name: "audit" }
  | { name: "setup" }
  | { name: "signIn" }
  | { name: "notFound" };

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

/**
 * Back and Forward return to where the page was scrolled. The browser cannot do it on its own: the page is short
 * until its data loads, and parts of it load at different times. So the app keeps the position in history.state and
 * holds the page at it until the page's height has been still for half a second (three seconds at most).
 * It stops at once when the person acts: a wheel, a touch, a key, a click (a scrollbar drag too), or a navigation.
 */
let restoring = 0;
function stopRestoring(): void {
  cancelAnimationFrame(restoring);
}
for (const name of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(name, stopRestoring, { passive: true });
function restoreScroll(): void {
  const y: unknown = (history.state as { scrollY?: unknown } | null)?.scrollY;
  stopRestoring();
  // An entry with no position (Forward to a page that was never scrolled and left) starts at the top.
  if (typeof y !== "number") {
    window.scrollTo(0, 0);
    return;
  }
  const started = performance.now();
  let height = -1;
  let stillSince = started;
  let placed = -1;
  const step = () => {
    const now = performance.now();
    const h = document.documentElement.scrollHeight;
    // The page moved while its height stayed: the person scrolled (a scrollbar drag fires no wheel event).
    if (placed >= 0 && h === height && Math.abs(window.scrollY - placed) > 1) return;
    if (h !== height) {
      height = h;
      stillSince = now;
    }
    // Scroll anchoring moves the page when content above loads: set the position again on each frame.
    placed = Math.min(y, Math.max(0, h - window.innerHeight));
    window.scrollTo(0, placed);
    const done = h - window.innerHeight >= y && now - stillSince > 500;
    if (!done && now - started < 3000) restoring = requestAnimationFrame(step);
  };
  restoring = requestAnimationFrame(step);
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (to === location.pathname + location.search) return;
  stopRestoring();
  if (options.replace === true) history.replaceState(null, "", to);
  else {
    // The page being left keeps its scroll position, for Back.
    history.replaceState({ scrollY: window.scrollY }, "");
    history.pushState(null, "", to);
  }
  listeners.forEach((l) => l());
  if (options.replace !== true) window.scrollTo(0, 0);
}
history.scrollRestoration = "manual";
window.addEventListener("popstate", restoreScroll);

/** The current path and query string. */
export function useLocation(): string {
  return useSyncExternalStore(subscribe, () => location.pathname + location.search);
}

export function routeOf(path: string): Route {
  const pathname = path.split("?")[0] ?? "/";
  const parts = pathname.split("/").filter((p) => p !== "");
  let decoded: string[];
  try {
    decoded = parts.map((p) => decodeURIComponent(p));
  } catch {
    return { name: "notFound" };
  }
  const [first, second, third, ...rest] = decoded;
  if (first === undefined) return { name: "projects" };
  if (first === "setup" && second === undefined) return { name: "setup" };
  if (first === "sign-in" && second === undefined) return { name: "signIn" };
  if (first === "admin-tokens" && second === undefined) return { name: "adminTokens" };
  if (first === "audit" && second === undefined) return { name: "audit" };
  if (first === "projects" && second !== undefined && rest.length === 0) {
    if (third === undefined) return { name: "project", key: second, tab: "preferences" };
    if ((TABS as readonly string[]).includes(third)) return { name: "project", key: second, tab: third as Tab };
  }
  // /projects/:key/preferences/:segment/:pref, one preference.
  if (first === "projects" && second !== undefined && third === "preferences" && rest.length === 2) {
    const [segment, pref] = rest as [string, string];
    return { name: "preference", key: second, segment, pref };
  }
  // /projects/:key/users/:user, one user's values.
  if (first === "projects" && second !== undefined && third === "users" && rest.length === 1) {
    return { name: "user", key: second, user: rest[0] as string };
  }
  return { name: "notFound" };
}

export function projectPath(key: string, tab: Tab = "preferences"): string {
  const base = `/projects/${encodeURIComponent(key)}`;
  return tab === "preferences" ? base : `${base}/${tab}`;
}

export function preferencePath(key: string, segment: string, pref: string): string {
  return `/projects/${encodeURIComponent(key)}/preferences/${encodeURIComponent(segment)}/${encodeURIComponent(pref)}`;
}

export function userPath(key: string, user: string): string {
  return `/projects/${encodeURIComponent(key)}/users/${encodeURIComponent(user)}`;
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { to: string };

/** An `<a>` that navigates without a page load. A modified click (new tab, new window) works as usual. */
export function Link({ to, onClick, children, ...rest }: LinkProps) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={go} {...rest}>
      {children}
    </a>
  );
}
