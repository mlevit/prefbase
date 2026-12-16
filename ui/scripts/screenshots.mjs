#!/usr/bin/env node
// Takes the README screenshots of the admin UI, each in a light and a dark copy, from a server that demo-seed.mjs filled.
//
//   PREFBASE_DEMO_USER=maya PREFBASE_DEMO_PASSWORD=<password> node ui/scripts/screenshots.mjs --base http://127.0.0.1:<port> --out docs/images
//
// It drives Playwright's Chromium (playwright-core, from ~/Library/Caches/ms-playwright), and closes it on every exit.
// `--chrome <binary>` or CHROME_PATH names another browser.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = flag("--base");
const out = flag("--out") ?? "docs/images";
const user = process.env.PREFBASE_DEMO_USER;
const password = process.env.PREFBASE_DEMO_PASSWORD;
if (base === undefined || !user || !password) {
  console.error("usage: screenshots.mjs --base http://127.0.0.1:<port> [--out docs/images]  (PREFBASE_DEMO_USER and PREFBASE_DEMO_PASSWORD set)");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const SHOTS = [
  // name, path, what to wait for, and what to scroll to first: a heading of the page, or 0 for the top
  ["overview", "/projects/lumen", "Highlight color", 0],
  ["lifecycle", "/projects/lumen/preferences/appearance/accent", "Pending revision", 0],
  ["functions", "/projects/lumen/preferences/notifications/topics", "Options function", "Functions"],
];
const executablePath = flag("--chrome") ?? process.env.CHROME_PATH;
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ["--disable-features=MacAppCodeSignClone"] });
try {
  for (const scheme of ["light", "dark"]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
    const login = await ctx.request.post(new URL("/api/admin/login", base).href, { data: { username: user, password }, headers: { Origin: new URL(base).origin } });
    if (!login.ok()) throw new Error(`sign-in failed: ${login.status()}`);
    const page = await ctx.newPage();
    for (const [name, path, ready, scroll] of SHOTS) {
      // Open the page, then wait for its content: the UI loads each screen as its own chunk.
      await page.goto(new URL(path, base).href);
      await page.getByText(ready, { exact: false }).first().waitFor();
      const top = scroll === 0 ? 0 : await page.getByRole("heading", { name: scroll, exact: true }).evaluate((el) => el.getBoundingClientRect().top + window.scrollY - 84);
      await page.evaluate((y) => window.scrollTo(0, y), top);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${out}/${name}-${scheme}.png` });
      console.log(`${out}/${name}-${scheme}.png`);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}
