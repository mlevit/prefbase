import { useLayoutEffect, useRef } from "react";
import { Link } from "../router.js";

/** How far the active tab stays from a scrolled edge: the width of the fade (`scroll-fade` in styles.css). */
const EDGE = 40;

/** Scrolls the row so `tab` is in view, clear of the fade. Sets scrollLeft: scrollIntoView could scroll the page too. */
function reveal(row: HTMLElement, tab: HTMLElement): void {
  const left = tab.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft;
  const right = left + tab.offsetWidth;
  if (left - EDGE < row.scrollLeft) row.scrollLeft = Math.max(0, left - EDGE);
  else if (right + EDGE > row.scrollLeft + row.clientWidth) row.scrollLeft = right + EDGE - row.clientWidth;
}

/** Sets data-fade on the row to the sides that hide tabs: "start", "end", "both", or nothing. */
function markFade(nav: HTMLElement): void {
  const start = nav.scrollLeft > 1;
  const end = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1;
  const fade = start && end ? "both" : start ? "start" : end ? "end" : "";
  if (fade === "") delete nav.dataset.fade;
  else nav.dataset.fade = fade;
}

/**
 * Section links that look like tabs. Each one is a real link with its own address, so a section can be bookmarked
 * and the back button works. The current one has `aria-current="page"`. On a narrow screen the row scrolls sideways:
 * the current tab is scrolled into view, and the side that hides tabs fades out.
 *
 * It never scrolls up and down. `overflow-x: auto` turns `overflow-y` to auto as well, so nothing may stick out below
 * the row: the grey line is an inset shadow of the row, not a border that the links overlap with a negative margin,
 * and the focus ring is drawn inside the link, where the row cannot clip it.
 */
export function Tabs({ label, items, current }: { label: string; items: { id: string; label: string; to: string }[]; current: string }) {
  const nav = useRef<HTMLElement>(null);

  // The current tab is in view on each page, and a tab that takes focus is too (onFocus below).
  useLayoutEffect(() => {
    const row = nav.current;
    if (row === null) return;
    const active = row.querySelector<HTMLElement>('[aria-current="page"]');
    if (active !== null) reveal(row, active);
    markFade(row);
    const onResize = () => markFade(row);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [current]);

  return (
    <nav
      ref={nav}
      aria-label={label}
      onScroll={(e) => markFade(e.currentTarget)}
      className="scroll-fade -mx-4 scroll-px-10 overflow-x-auto overflow-y-hidden px-4 shadow-[inset_0_-1px_0_var(--border)] sm:mx-0 sm:px-0"
    >
      <ul className="flex min-w-max gap-1">
        {items.map((item) => {
          const active = item.id === current;
          return (
            <li key={item.id} className="flex">
              <Link
                to={item.to}
                aria-current={active ? "page" : undefined}
                onFocus={(e) => {
                  if (nav.current !== null) reveal(nav.current, e.currentTarget);
                }}
                className={
                  "flex h-11 items-center border-b-2 px-3 text-sm font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2 motion-reduce:transition-none " +
                  (active ? "border-accent text-fg" : "border-transparent text-muted hover:border-border-strong hover:text-fg")
                }
              >
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
