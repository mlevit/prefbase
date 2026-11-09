/** The theme choice: `system` follows the device. It lives in this browser only. */
export type ThemeChoice = "system" | "light" | "dark";

const KEY = "prefbase.theme";

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

/** Sets `data-theme` on <html>: styles.css redefines the tokens for it. */
export function applyTheme(choice: ThemeChoice): void {
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  try {
    if (choice === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage can be blocked (a private window). The choice then lasts until the page reloads.
  }
}
