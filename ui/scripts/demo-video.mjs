#!/usr/bin/env node
// Records the demo video of the README: raise a limit, preview the change and publish it. It runs against a server that
// demo-seed.mjs filled, and it changes that server (the preference font_size gets a new version), so run it last.
//
//   PREFBASE_DEMO_USER=maya PREFBASE_DEMO_PASSWORD=<password> node ui/scripts/demo-video.mjs --base http://127.0.0.1:<port> --out demo.webm
//
// Playwright's video has no mouse pointer, so the page draws one that follows the mouse. To make the GIF of the README:
//   ffmpeg -i demo.webm -vf "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" docs/images/demo.gif
import { chromium } from "playwright-core";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = flag("--base");
const out = flag("--out") ?? "demo.webm";
const user = process.env.PREFBASE_DEMO_USER;
const password = process.env.PREFBASE_DEMO_PASSWORD;
if (base === undefined || !user || !password) {
  console.error("usage: demo-video.mjs --base http://127.0.0.1:<port> [--out demo.webm]  (PREFBASE_DEMO_USER and PREFBASE_DEMO_PASSWORD set)");
  process.exit(2);
}

const POINTER = `
  window.addEventListener("DOMContentLoaded", () => {
    const dot = document.createElement("div");
    dot.style.cssText = "position:fixed;z-index:2147483647;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(99,102,241,.55);border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4);pointer-events:none;left:-40px;top:-40px;transition:transform .12s";
    document.documentElement.appendChild(dot);
    window.addEventListener("mousemove", (e) => { dot.style.left = e.clientX + "px"; dot.style.top = e.clientY + "px"; }, true);
    window.addEventListener("mousedown", () => { dot.style.transform = "scale(.7)"; }, true);
    window.addEventListener("mouseup", () => { dot.style.transform = "scale(1)"; }, true);
  });
`;

const dir = mkdtempSync(join(tmpdir(), "prefbase-video-"));
const executablePath = flag("--chrome") ?? process.env.CHROME_PATH;
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ["--disable-features=MacAppCodeSignClone"] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: "dark", recordVideo: { dir, size: { width: 1280, height: 720 } } });
  const login = await ctx.request.post(new URL("/api/admin/login", base).href, { data: { username: user, password }, headers: { Origin: new URL(base).origin } });
  if (!login.ok()) throw new Error(`sign-in failed: ${login.status()}`);
  await ctx.addInitScript(POINTER);
  const page = await ctx.newPage();
  const pause = (ms) => page.waitForTimeout(ms);
  const clickOn = async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 24 });
    await pause(350);
    await page.mouse.down();
    await page.mouse.up();
  };

  await page.goto(new URL("/projects/lumen", base).href);
  await page.getByText("Highlight color").first().waitFor();
  await pause(1800);
  await clickOn(page.getByRole("link", { name: /^font_size/ }));
  await page.getByRole("heading", { name: "font_size" }).waitFor();
  await pause(1500);
  await clickOn(page.getByRole("button", { name: "Edit", exact: true }));
  const max = page.getByLabel("Maximum");
  await max.waitFor();
  await pause(900);
  await clickOn(max);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("40", { delay: 180 });
  await pause(900);
  await clickOn(page.getByRole("button", { name: "Save revision" }));
  await page.getByText("Pending revision").first().waitFor();
  await pause(3200);
  await clickOn(page.getByRole("button", { name: "Publish", exact: true }));
  await page.getByText("Version 2").first().waitFor();
  await pause(2600);

  const video = page.video();
  await ctx.close();
  copyFileSync(await video.path(), out);
  console.log(out);
} finally {
  await browser.close();
}
