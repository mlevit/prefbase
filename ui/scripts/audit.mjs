#!/usr/bin/env node
// The UI audit: drives every screen of a running Prefbase in Playwright's Chromium and measures the layout, the focus,
// the contrast and the keyboard flow. It starts no server. It prints a table of findings and exits 1 when there is one.
// The browser is Playwright's Chromium (`bunx playwright-core install chromium`, kept in ~/Library/Caches/ms-playwright),
// or the binary of --chrome or CHROME_PATH. It is never the real Google Chrome.
//
//   node ui/scripts/audit.mjs --base http://127.0.0.1:<port> [--out <dir>] [--widths 375,1280]
//          [--themes light] [--screens projects,helm-preferences] [--jobs <n>] [--chrome <binary>]
//
// Each width runs in its own Chrome, side by side (--jobs, default all five). The checks that run once (the theme
// menu, reduced motion, loading, offline, scroll restoration, focus after navigation) follow at 375 and 1280.
//
// Sign-in, one of:
// - PREFBASE_AUDIT_USER and PREFBASE_AUDIT_PASSWORD: the audit signs in once, through POST /api/admin/login.
// - PREFBASE_AUDIT_HEADERS: a JSON object of headers sent with every request, as a trusted proxy sends them.
//
// The screens come from the content that scripts/audit-seed.mjs makes (projects helm, stress, media, audit-empty,
// audit-retired and audit-deleted). A screen whose content is missing is skipped and named in the output.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const WIDTHS = [320, 375, 768, 1280, 1920];
const HEIGHT = { 320: 640, 375: 740, 768: 1024, 1280: 800, 1920: 1080 };
/** Below this width the audit emulates a touch screen: a phone or a tablet. */
const COARSE_BELOW = 1024;

// ---- Arguments ----

function parseArgs(argv) {
  const opts = { out: "ui-audit", widths: WIDTHS, themes: ["light", "dark"], screens: undefined, chrome: undefined, base: undefined, jobs: WIDTHS.length };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--base") opts.base = value;
    else if (flag === "--out") opts.out = value;
    else if (flag === "--jobs") opts.jobs = Math.max(1, Number(value));
    else if (flag === "--widths") opts.widths = value.split(",").map(Number);
    else if (flag === "--themes") opts.themes = value.split(",");
    else if (flag === "--screens") opts.screens = value.split(",");
    else if (flag === "--chrome") opts.chrome = value;
    else {
      console.error(`unknown argument ${flag}`);
      process.exit(2);
    }
    i++;
  }
  if (opts.base === undefined) {
    console.error("usage: audit.mjs --base http://127.0.0.1:<port> [--out dir] [--widths 320,375] [--themes light,dark] [--screens a,b] [--jobs n] [--chrome path]");
    process.exit(2);
  }
  return opts;
}

// ---- Sign-in and the content the screens need ----

async function credentials(base) {
  if (process.env.PREFBASE_AUDIT_HEADERS) return { headers: JSON.parse(process.env.PREFBASE_AUDIT_HEADERS), cookie: undefined };
  const user = process.env.PREFBASE_AUDIT_USER;
  const password = process.env.PREFBASE_AUDIT_PASSWORD;
  if (!user || !password) throw new Error("set PREFBASE_AUDIT_USER and PREFBASE_AUDIT_PASSWORD, or PREFBASE_AUDIT_HEADERS");
  const res = await fetch(new URL("/api/admin/login", base), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: user, password }) });
  if (!res.ok) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const value = /prefbase_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (value === undefined) throw new Error("sign-in set no prefbase_session cookie");
  return { headers: {}, cookie: value };
}

function apiClient(base, auth) {
  const headers = { Accept: "application/json", ...auth.headers, ...(auth.cookie ? { Cookie: `prefbase_session=${auth.cookie}` } : {}) };
  return async (path) => {
    const res = await fetch(new URL(`/api/admin${path}`, base), { headers });
    return res.ok ? res.json() : undefined;
  };
}

const enc = encodeURIComponent;
const projectPath = (key, tab) => `/projects/${enc(key)}${tab && tab !== "preferences" ? `/${tab}` : ""}`;
const prefPath = (key, segment, pref) => `/projects/${enc(key)}/preferences/${enc(segment)}/${enc(pref)}`;

/**
 * The screens and, for each one, the overlays to open. A trigger is a button's accessible name, or a RegExp for it.
 * `enter: true` means Enter in the first text box submits the form harmlessly (an empty or unchanged form).
 * `kind`: "editor" is an inline value editor, "panel" a part that opens in the page (a test run's result, or the
 * element that `waitFor` names), and "dialog" or
 * "menu" an overlay (a sheet when left out). `select`, `toggle` and `choose` set a form's controls (a select, a switch,
 * a radio by its fieldset's legend), then `click` presses buttons in the overlay by name.
 */
async function discover(api) {
  const projects = (await api("/projects")) ?? [];
  const has = (key) => projects.some((p) => p.key === key);
  const screens = [];
  const add = (id, path, overlays = [], extra = {}) => screens.push({ id, path, overlays, ...extra });

  add("projects", "/", [{ trigger: "New project", enter: true }, { trigger: "Import file" }, { trigger: /account menu$/, kind: "menu" }]);
  add("admin-tokens", "/admin-tokens", [{ trigger: "New admin token", enter: true }]);
  // The whole audit log, a row's stored change, the rows with no project (setup, sign-ins, admin tokens and a deleted
  // project's rows), and a filter that matches nothing.
  add("audit", "/audit", [{ trigger: "Show the stored change", kind: "panel", waitFor: "[data-audit-change]" }]);
  add("audit-no-project", "/audit?project=none");
  add("audit-no-match", "/audit?action=no.such.action&actor=nobody");
  add("not-found", "/this-page-does-not-exist");
  // A screen for something that does not exist gets a 404 from the API: the console logs it, as expected.
  add("project-missing", "/projects/no-such-project", [], { missing: true });

  if (has("helm")) {
    const defs = await api("/projects/helm/definitions");
    const details = [];
    for (const p of defs.preferences) details.push(await api(`/projects/helm/segments/${enc(p.segment)}/preferences/${enc(p.key)}`));
    const find = (fn) => details.find((d) => d !== undefined && fn(d));
    const segment = defs.segments.find((s) => s.scope === "project")?.key;
    add("helm-preferences", projectPath("helm"), [
      { trigger: "Edit project", enter: true },
      { trigger: "New segment", enter: true },
      { trigger: "New preference", enter: true },
      // The form's other sections: the fields of a list of objects, and the number rules with a null default.
      { trigger: "New preference", variant: "list-of-objects", select: [["Type", "list"], ["Each item is", "object"]] },
      { trigger: "New preference", variant: "int-nullable", select: [["Type", "int"]], toggle: ["Can be empty", "Default is null"] },
      ...(segment ? [{ trigger: `Edit segment ${segment}` }] : []),
      { trigger: /^Publish /, kind: "dialog" },
      { trigger: /^Edit value of /, kind: "editor" },
    ], { toastCheck: true, scrollCheck: true });
    add("helm-users", projectPath("helm", "users"));
    add("helm-tokens", projectPath("helm", "tokens"), [{ trigger: "New token", enter: true }, { trigger: /^Revoke /, kind: "dialog" }]);
    add("helm-audit", projectPath("helm", "audit"));
    add("helm-definition", projectPath("helm", "definition"), [{ trigger: "Import file" }], { tabsCheck: true });
    const draft = find((d) => d.state === "draft");
    const safe = find((d) => d.pending?.class === "safe");
    const migrating = find((d) => d.pending?.class === "migrating");
    const deprecated = find((d) => d.state === "deprecated" && d.deprecated?.replacedBy);
    const retired = find((d) => d.state === "retired");
    const valued = find((d) => d.scope === "project" && d.state === "public" && d.pending === null);
    const aliased = find((d) => d.aliases.length > 0);
    if (draft) add("pref-draft", prefPath("helm", draft.segment, draft.key), [{ trigger: "Publish", kind: "dialog" }]);
    if (safe) add("pref-pending-safe", prefPath("helm", safe.segment, safe.key), [{ trigger: "Publish", kind: "dialog" }, { trigger: "Discard", kind: "dialog" }, { trigger: "Rename", enter: true }]);
    // The migration wizard: the converter form, the map table, and a dry run with its counts, samples and plan hash.
    if (migrating) {
      add("pref-pending-migrating", prefPath("helm", migrating.segment, migrating.key), [
        { trigger: "Migrate values" },
        { trigger: "Migrate values", variant: "map", select: [["Converter", "map"]] },
        { trigger: "Migrate values", variant: "dry-run", click: ["Dry run"] },
      ]);
    }
    // A done migration: the Migrations card and the undo's dry run. A replace: the forward note on its banner.
    const migrated = find((d) => d.versions.some((v) => v.note === "Never wait past 90%"));
    if (migrated) add("pref-migrated", prefPath("helm", migrated.segment, migrated.key), [{ trigger: /^Undo the migration/ }]);
    const replaced = find((d) => d.state === "deprecated" && d.key === "pr_ask_after");
    if (replaced) add("pref-replaced", prefPath("helm", replaced.segment, replaced.key));
    if (deprecated) add("pref-deprecated", prefPath("helm", deprecated.segment, deprecated.key), [{ trigger: "Restore", kind: "dialog" }, { trigger: "Retire", kind: "dialog" }]);
    if (retired) add("pref-retired", prefPath("helm", retired.segment, retired.key));
    if (valued) {
      add("pref-value", prefPath("helm", valued.segment, valued.key), [
        { trigger: "Edit", enter: true },
        { trigger: "Deprecate" },
        { trigger: "Replace" },
        // A target with other allowed values: the map table starts with the values the target does not allow.
        { trigger: "Replace", variant: "map", select: [["Replace with", "supervisors/issues_reply_wait"], ["Converter", "map"]] },
        { trigger: /^Edit value of /, kind: "editor" },
      ]);
    }
    if (aliased) add("pref-aliased", prefPath("helm", aliased.segment, aliased.key), [{ trigger: /^Remove the old key /, kind: "dialog" }]);
    const users = await api("/projects/helm/users?limit=1&offset=0");
    const first = users?.users[0]?.userId;
    if (first) add("helm-user", `/projects/helm/users/${enc(first)}`, [{ trigger: /^Edit value of /, kind: "editor" }]);
    add("helm-user-unknown", "/projects/helm/users/nobody-has-read-this-user");
    add("pref-missing", prefPath("helm", "ui", "no_such_preference"), [], { missing: true });
  }
  if (has("stress")) {
    const defs = await api("/projects/stress/definitions");
    const long = defs.preferences.find((p) => p.key.length === 64);
    add("stress-preferences", projectPath("stress"), [{ trigger: "New preference" }]);
    if (long) add("stress-preference", prefPath("stress", long.segment, long.key), [{ trigger: "Edit" }]);
    add("stress-users", projectPath("stress", "users"));
    const users = await api("/projects/stress/users?limit=1&offset=0&prefix=long-user");
    const longUser = users?.users[0]?.userId;
    if (longUser) add("stress-user", `/projects/stress/users/${enc(longUser)}`, [{ trigger: /^Edit value of /, kind: "editor" }]);
    add("stress-tokens", projectPath("stress", "tokens"));
    add("stress-definition", projectPath("stress", "definition"));
  }
  if (has("media")) {
    // Functions: the form's code editors, the Functions card, its test run, the options picker and the not-offered marker.
    add("fn-preferences", projectPath("media"), [
      {
        trigger: "New preference",
        variant: "functions",
        select: [["Type", "list"], ["Each item is", "int"]],
        choose: [["Allowed items", "From a function"], ["Default value", "From a function"]],
      },
      // The fallback editors of the other kinds: map keys beside the entry values, whole objects as JSON, a bool's toggles.
      { trigger: "New preference", variant: "functions-map", select: [["Type", "map"], ["Each item is", "string"]], choose: [["Allowed keys", "From a function"]] },
      { trigger: "New preference", variant: "functions-objects", select: [["Type", "list"], ["Each item is", "object"]], choose: [["Allowed items", "From a function"]] },
      { trigger: "New preference", variant: "functions-bool", select: [["Type", "bool"]], choose: [["Allowed values", "From a function"]] },
      { trigger: "Edit value of genres", kind: "editor" },
    ]);
    add("pref-fn-options", prefPath("media", "catalog", "genres"), [
      { trigger: "Edit", enter: true },
      // The Edit sheet after a test run of its code.
      { trigger: "Edit", variant: "tested", click: ["Test the options function"] },
      { trigger: "Test the options function", kind: "panel" },
      { trigger: "Edit value of genres", kind: "editor" },
    ]);
    add("pref-fn-failed", prefPath("media", "catalog", "start_page"), [{ trigger: "Test the default function", kind: "panel" }]);
    // size: the options as a select, and the new code of its pending revision.
    add("pref-fn-pending", prefPath("media", "catalog", "size"), [{ trigger: "Publish", kind: "dialog" }, { trigger: "Edit value of size", kind: "editor" }]);
    add("pref-fn-draft", prefPath("media", "catalog", "new_genres"), [{ trigger: "Publish", kind: "dialog" }]);
    // The pickers: a map's rows editor, the objects checklist and a bool with one value on offer, each with a stored
    // value that is no longer on offer.
    add("fn-user", `/projects/media/users/${enc("viewer@example.test")}`, [
      { trigger: "Edit value of favourite_genres", kind: "editor" },
      { trigger: "Edit value of channels", kind: "editor" },
      { trigger: "Edit value of profiles", kind: "editor" },
      { trigger: "Edit value of autoplay", kind: "editor" },
    ]);
    add("pref-fn-objects", prefPath("media", "viewer", "profiles"), [{ trigger: "Test the options function", kind: "panel" }]);
  }
  if (has("audit-empty")) {
    for (const tab of ["preferences", "users", "tokens", "audit"]) add(`empty-${tab}`, projectPath("audit-empty", tab));
  }
  // A retired project offers the delete in its header. The dialog only opens: the audit never deletes.
  if (has("audit-retired")) add("retired-project", projectPath("audit-retired"), [{ trigger: "Delete project", kind: "dialog" }]);
  return screens;
}

// ---- What runs in the page ----
// Playwright sends this function's source to every new document, so it must not use anything outside itself.

function auditLib() {
  const A = {};
  window.__audit = A;
  A.csp = [];
  document.addEventListener("securitypolicyviolation", (e) => A.csp.push(`${e.violatedDirective}: ${e.blockedURI}`));

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  let ctx = null;
  const colours = new Map();
  /** Any CSS colour (oklch included) as sRGB 0-255 and alpha 0-1, through a canvas. */
  A.rgba = (value) => {
    if (colours.has(value)) return colours.get(value);
    ctx ??= canvas.getContext("2d", { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0,0,0,0)";
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    const c = { r, g, b, a: a / 255 };
    colours.set(value, c);
    return c;
  };
  const over = (top, bottom) => {
    const a = top.a + bottom.a * (1 - top.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (k) => (top[k] * top.a + bottom[k] * bottom.a * (1 - top.a)) / a;
    return { r: mix("r"), g: mix("g"), b: mix("b"), a };
  };
  const lum = (c) => {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
  };
  A.ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };
  const hex = (c) => `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

  /** The colour behind an element: its own background and every ancestor's, composited. */
  A.background = (el) => {
    const layers = [];
    for (let a = el; a; a = a.parentElement) {
      const c = A.rgba(getComputedStyle(a).backgroundColor);
      if (c.a > 0) layers.push(c);
      if (c.a >= 1) break;
    }
    let result = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) result = over(layers[i], result);
    return result;
  };
  const opacity = (el) => {
    let o = 1;
    for (let a = el; a; a = a.parentElement) o *= parseFloat(getComputedStyle(a).opacity);
    return o;
  };

  A.label = (el) => {
    if (!el || el.nodeType !== 1) return String(el);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    const name = (el.getAttribute("aria-label") || el.getAttribute("title") || (tag === "input" || tag === "select" ? "" : el.textContent) || "").replace(/\s+/g, " ").trim().slice(0, 48);
    const classes = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join(".") : "";
    return `${tag}${role ? `[role=${role}]` : ""}${name ? ` "${name}"` : classes ? `.${classes}` : ""}`;
  };

  A.visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0 || s.clipPath === "inset(50%)") return false;
      if (a.tagName === "DETAILS" && !a.open && a !== el && !el.closest("summary")) return false;
    }
    return true;
  };

  /** The open overlay (sheet, dialog or menu), or undefined. Toasts are not overlays. */
  A.overlay = () => {
    const toasts = document.querySelector('[aria-label="Notifications"]');
    const all = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')].filter((el) => !toasts?.contains(el) && A.visible(el));
    return all.at(-1);
  };
  const scope = () => A.overlay() ?? document.body;

  const inFlow = (el) => !["absolute", "fixed"].includes(getComputedStyle(el).position);
  const textOf = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== "");
  const firstLine = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.textContent.trim() === "" || !A.visible(n.parentElement)) continue;
      const i = n.textContent.search(/\S/);
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + 1);
      const r = range.getClientRects()[0];
      if (r && r.height > 0) return r;
    }
    return undefined;
  };
  const centre = (r) => (r.top + r.bottom) / 2;
  const isButtonLike = (el) => el.tagName === "BUTTON" || (el.tagName === "A" && /\binline-flex\b/.test(el.className) && /\bborder\b/.test(el.className));

  // ---- Checks. Each returns [{ rule, el, value }]. ----

  A.overflow = () => {
    const out = [];
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > vw + 0.5) {
      // The elements that stick out while their parent does not: the origin of the overflow.
      const origins = [...document.body.querySelectorAll("*")].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.right <= vw + 0.5 || !A.visible(el)) return false;
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") return false;
        const p = el.parentElement?.getBoundingClientRect();
        return p === undefined || p.right <= vw + 0.5;
      });
      out.push({ rule: "overflow-x", el: origins.slice(0, 3).map(A.label).join(", ") || "html", value: `page is ${document.documentElement.scrollWidth}px wide in a ${vw}px viewport` });
    }
    return out;
  };

  /** A box that scrolls up and down without meaning to: overflow-y auto or scroll, and no data-scroll. */
  A.scrollY = () => {
    const out = [];
    for (const el of scope().querySelectorAll("*")) {
      const s = getComputedStyle(el);
      if (s.overflowY !== "auto" && s.overflowY !== "scroll") continue;
      if (el.matches("textarea, select, [data-scroll]") || !A.visible(el)) continue;
      if (s.overflowY === "scroll" || el.scrollHeight > el.clientHeight + 0.5) {
        out.push({ rule: "scroll-y", el: A.label(el), value: `scrollHeight ${el.scrollHeight} > clientHeight ${el.clientHeight}` });
      }
    }
    return out;
  };

  /**
   * Vertical alignment. A button, badge, switch or icon in a flex row: with align-items center, its centre must be on
   * the row's centre line. Otherwise (start, stretch, a grid), on the centre of its neighbour's first line of text.
   */
  A.align = () => {
    const out = [];
    const atoms = [...scope().querySelectorAll('button, a, [role="switch"], svg, img, input[type="checkbox"], input[type="radio"], [data-badge]')].filter(
      (el) => A.visible(el) && (el.tagName !== "A" || isButtonLike(el)) && !(el.tagName.toLowerCase() === "svg" && el.parentElement?.closest("svg")),
    );
    for (const atom of atoms) {
      if (atom.closest(".sr-only") || atom.getAttribute("aria-hidden") === "true" && atom.tagName === "INPUT") continue;
      let item = atom;
      let wrapped = false;
      while (item.parentElement && item.parentElement !== document.body && item.parentElement.children.length === 1 && !textOf(item.parentElement)) {
        item = item.parentElement;
        if (item.matches("button, a")) wrapped = true;
      }
      // An icon that is a button's only content: the button is the atom, measured on its own.
      if (wrapped && !atom.matches("button, a")) continue;
      const box = item.parentElement;
      if (!box) continue;
      const s = getComputedStyle(box);
      const flexRow = s.display.includes("flex") && s.flexDirection.startsWith("row");
      const grid = s.display.includes("grid");
      if ((!flexRow && !grid) || !inFlow(item)) continue;
      const ir = item.getBoundingClientRect();
      const ar = atom.getBoundingClientRect();
      const mates = [...box.children].filter((c) => c !== item && inFlow(c) && A.visible(c)).filter((c) => {
        const r = c.getBoundingClientRect();
        return Math.min(r.bottom, ir.bottom) - Math.max(r.top, ir.top) > 0;
      });
      const textMates = textOf(box) && !box.matches("button, a");
      if (mates.length === 0 && !textMates && !box.matches("button, a")) continue;
      if ((flexRow || grid) && s.alignItems === "center") {
        // A grid row centres its items in the row's track: the tallest item spans it.
        let expected;
        if (flexRow && (s.flexWrap === "nowrap" || mates.every((m) => Math.abs(centre(m.getBoundingClientRect()) - centre(ir)) < 0.5))) {
          const r = box.getBoundingClientRect();
          const top = r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop);
          const bottom = r.bottom - parseFloat(s.borderBottomWidth) - parseFloat(s.paddingBottom);
          expected = s.flexWrap === "nowrap" ? (top + bottom) / 2 : centre(ir);
        } else {
          const rects = [ir, ...mates.map((m) => m.getBoundingClientRect())];
          expected = (Math.min(...rects.map((r) => r.top)) + Math.max(...rects.map((r) => r.bottom))) / 2;
        }
        const off = centre(ar) - expected;
        if (Math.abs(off) > 1) out.push({ rule: "align-centre", el: `${A.label(atom)} in ${A.label(box)}`, value: `${off.toFixed(1)}px off the row's centre line` });
        continue;
      }
      // start, stretch or a grid: the neighbour's first line of text.
      const neighbour = mates.find((m) => firstLine(m) !== undefined);
      const line = neighbour ? firstLine(neighbour) : undefined;
      if (!line) continue;
      const off = centre(ar) - centre(line);
      if (Math.abs(off) > 1 && Math.abs(off) < Math.max(ar.height, line.height)) {
        out.push({ rule: "align-text", el: `${A.label(atom)} beside ${A.label(neighbour)}`, value: `${off.toFixed(1)}px off the first line of text` });
      }
    }
    return out;
  };

  /**
   * A select's chevron, and a date input's (DateInput), sits as far from the right edge as the text sits from the left one.
   * Only a browser that has ::-webkit-calendar-picker-indicator draws the date chevron; the audit runs in Chrome.
   */
  A.chevrons = () => {
    const out = [];
    for (const sel of scope().querySelectorAll('select, input[type="date"]')) {
      if (!A.visible(sel)) continue;
      const s = getComputedStyle(sel);
      const svg = sel.parentElement?.querySelector(":scope > span svg");
      if (!svg) {
        out.push({ rule: "select-chevron", el: A.label(sel), value: `no drawn chevron (appearance ${s.appearance})` });
        continue;
      }
      const r = sel.getBoundingClientRect();
      const c = svg.getBoundingClientRect();
      const left = parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
      const right = r.right - c.right;
      if (Math.abs(right - left) > 1) out.push({ rule: "select-chevron", el: A.label(sel), value: `chevron ${right.toFixed(1)}px from the right edge, text ${left.toFixed(1)}px from the left` });
      const clear = parseFloat(s.paddingRight) + parseFloat(s.borderRightWidth) - (r.right - c.left);
      if (clear < 4) out.push({ rule: "select-chevron", el: A.label(sel), value: `text can run ${(-clear).toFixed(1)}px under the chevron` });
      if (Math.abs(centre(c) - centre(r)) > 1) out.push({ rule: "select-chevron", el: A.label(sel), value: `chevron ${(centre(c) - centre(r)).toFixed(1)}px off the centre` });
    }
    return out;
  };

  /**
   * The box a tap hits: a checkbox's or a switch's label, or a link with a larger ::after (a row cover, or the
   * touch-target utility, centred on the link). A box that an ancestor clips (overflow) is cut to that ancestor.
   */
  const target = (el) => {
    if (el.matches('input[type="checkbox"], input[type="radio"], [role="switch"]')) return (el.closest("label") ?? el).getBoundingClientRect();
    const r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    const after = getComputedStyle(el, "::after");
    if (after.position === "absolute" && after.content !== "none") {
      if (after.translate !== "none") {
        // Centred on the link: the touch-target utility.
        const w = Math.max(r.width, parseFloat(after.width) || 0);
        const h = Math.max(r.height, parseFloat(after.height) || 0);
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        box = { left: cx - w / 2, top: cy - h / 2, right: cx + w / 2, bottom: cy + h / 2 };
      } else {
        // inset-0: the containing block, the nearest positioned ancestor (a row cover).
        let cb = el;
        while (cb && getComputedStyle(cb).position === "static") cb = cb.parentElement;
        const c = (cb ?? document.body).getBoundingClientRect();
        box = { left: Math.min(r.left, c.left), top: Math.min(r.top, c.top), right: Math.max(r.right, c.right), bottom: Math.max(r.bottom, c.bottom) };
      }
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const c = a.getBoundingClientRect();
        box = { left: Math.max(box.left, c.left), top: Math.max(box.top, c.top), right: Math.min(box.right, c.right), bottom: Math.min(box.bottom, c.bottom) };
      }
    }
    return { width: box.right - box.left, height: box.bottom - box.top };
  };
  /** A link inside a sentence: WCAG's inline exception to the target size. */
  const inSentence = (el) => el.tagName === "A" && getComputedStyle(el).display === "inline" && textOf(el.parentElement);
  const controls = () =>
    [...scope().querySelectorAll('button, a[href], input, select, textarea, summary, [role="switch"], [role^="menuitem"]')].filter(
      (el) => A.visible(el) && !(el.tagName === "INPUT" && (el.type === "hidden" || el.getAttribute("aria-hidden") === "true")) && !el.closest(".sr-only"),
    );

  /** Touch targets (44 px) on a coarse pointer, and one height scale for controls on a fine one. */
  A.sizes = (coarse) => {
    const out = [];
    const SCALE = [32, 36, 44];
    for (const el of controls()) {
      if (el.matches('[aria-label="Skip to content"], a[href="#main"]')) continue;
      if (coarse) {
        if (inSentence(el)) continue;
        const r = target(el);
        if (r.height < 43.5 || r.width < 43.5) out.push({ rule: "target-size", el: A.label(el), value: `${r.width.toFixed(0)}x${r.height.toFixed(0)}px, under 44x44` });
      } else if (el.matches('button, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), select') || isButtonLike(el)) {
        const h = Math.round(el.getBoundingClientRect().height);
        if (!SCALE.includes(h)) out.push({ rule: "height-scale", el: A.label(el), value: `${h}px is not on the scale ${SCALE.join(", ")}` });
      } else if (el.matches('input[type="checkbox"], input[type="radio"], [role="switch"]')) {
        const h = Math.round(target(el).height);
        // A row with a second line of help text is taller than any control: only a one-line row is on the scale.
        if (!SCALE.includes(h) && h < 44) out.push({ rule: "height-scale", el: A.label(el.closest("label") ?? el), value: `${h}px row is not on the scale ${SCALE.join(", ")}` });
      }
    }
    // Controls side by side share a height.
    if (!coarse) {
      const rows = new Set(controls().filter((el) => el.matches("button, input, select") || isButtonLike(el)).map((el) => el.parentElement));
      for (const row of rows) {
        const s = getComputedStyle(row);
        if (!s.display.includes("flex") || !s.flexDirection.startsWith("row")) continue;
        const kids = [...row.children].filter((c) => (c.matches("button, input, select") || isButtonLike(c)) && A.visible(c));
        const heights = [...new Set(kids.map((c) => Math.round(c.getBoundingClientRect().height)))];
        if (heights.length > 1) out.push({ rule: "height-mismatch", el: A.label(row), value: `controls side by side are ${heights.join(" and ")}px high` });
      }
    }
    return out;
  };

  /** Text contrast (WCAG AA), the borders of form controls and the icons of icon-only buttons (3:1). */
  A.contrast = () => {
    const groups = new Map();
    const note = (rule, el, fg, bg, need) => {
      const ratio = A.ratio(fg, bg);
      if (ratio >= need) return;
      const key = `${rule} ${hex(fg)} ${hex(bg)}`;
      const g = groups.get(key) ?? { rule, el: A.label(el), value: `${ratio.toFixed(2)}:1 < ${need}:1 (${hex(fg)} on ${hex(bg)})`, n: 0 };
      g.n++;
      groups.set(key, g);
    };
    const skip = (el) => el.closest('button:disabled, [aria-disabled="true"], fieldset:disabled, input:disabled, select:disabled, textarea:disabled, .sr-only, option, script, style, title, noscript');
    const walker = document.createTreeWalker(scope(), NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || n.textContent.trim() === "" || skip(el) || !A.visible(el)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      if (range.getBoundingClientRect().width < 1) continue;
      const s = getComputedStyle(el);
      const bg = A.background(el);
      const c = A.rgba(s.color);
      const fg = over({ ...c, a: c.a * opacity(el) }, bg);
      const size = parseFloat(s.fontSize);
      const large = size >= 24 || (size >= 18.66 && parseInt(s.fontWeight, 10) >= 700);
      note("contrast-text", el, fg, bg, large ? 3 : 4.5);
    }
    for (const el of scope().querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea, [role="switch"]')) {
      if (skip(el) || !A.visible(el) || el.getAttribute("aria-hidden") === "true") continue;
      const s = getComputedStyle(el);
      if (el.getAttribute("role") === "switch" && el.getAttribute("aria-checked") === "true") continue;
      if (parseFloat(s.borderTopWidth) === 0) continue;
      note("contrast-control", el, A.rgba(s.borderTopColor), A.background(el.parentElement), 3);
    }
    for (const btn of scope().querySelectorAll("button")) {
      if (skip(btn) || !A.visible(btn) || btn.textContent.trim() !== "") continue;
      const svg = btn.querySelector("svg");
      if (svg) note("contrast-icon", btn, A.rgba(getComputedStyle(svg).color), A.background(btn), 3);
    }
    return [...groups.values()].map((g) => ({ rule: g.rule, el: g.el, value: `${g.value}${g.n > 1 ? `, ${g.n} times` : ""}` }));
  };

  /** Long content: text cut off with no title to read it, and text clipped without an ellipsis. */
  A.truncation = () => {
    const out = [];
    for (const el of scope().querySelectorAll("*")) {
      const s = getComputedStyle(el);
      if (s.overflowX === "visible" || !A.visible(el) || el.matches("textarea, input, select, pre, [data-scroll], svg, svg *")) continue;
      const clamped = s.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1;
      const cut = el.scrollWidth > el.clientWidth + 1;
      if (!clamped && !cut) continue;
      if (s.overflowX === "auto" || s.overflowX === "scroll") continue;
      const titled = el.closest("[title]") !== null;
      if ((s.textOverflow === "ellipsis" || clamped) && !titled) out.push({ rule: "truncated-no-title", el: A.label(el), value: clamped ? "line-clamped text with no title" : "text cut with an ellipsis and no title" });
      else if (s.textOverflow !== "ellipsis" && !clamped && textOf(el)) out.push({ rule: "text-clipped", el: A.label(el), value: `${el.scrollWidth - el.clientWidth}px of text clipped with no ellipsis` });
    }
    return out;
  };

  /** A disabled button says why, with visible text that it points to (aria-describedby). */
  A.disabled = () => {
    const out = [];
    for (const btn of scope().querySelectorAll("button:disabled")) {
      if (!A.visible(btn) || btn.getAttribute("aria-busy") === "true") continue;
      const ids = (btn.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
      const shown = ids.map((id) => document.getElementById(id)).some((d) => d && A.visible(d) && d.textContent.trim() !== "");
      if (!shown) out.push({ rule: "disabled-no-reason", el: A.label(btn), value: "disabled with no visible reason: hide it, or show why" });
    }
    return out;
  };

  /** Keys and tokens can be selected and copied. Icons come in three sizes. Empty states name a next step. */
  A.details = () => {
    const out = [];
    for (const el of scope().querySelectorAll(".font-mono, code")) {
      if (!A.visible(el) || el.closest("button, select, option")) continue;
      if (getComputedStyle(el).userSelect === "none") out.push({ rule: "select-none", el: A.label(el), value: "a key or value that cannot be selected" });
    }
    for (const svg of scope().querySelectorAll("svg")) {
      if (!A.visible(svg) || svg.parentElement?.closest("svg")) continue;
      const r = svg.getBoundingClientRect();
      if (![16, 20, 24].includes(Math.round(r.width)) || Math.round(r.width) !== Math.round(r.height)) out.push({ rule: "icon-size", el: A.label(svg.parentElement), value: `${r.width.toFixed(0)}x${r.height.toFixed(0)}px icon, not 16, 20 or 24` });
    }
    for (const t of scope().querySelectorAll("time")) {
      const title = t.getAttribute("title") ?? "";
      if (!t.hasAttribute("datetime") || !/\b(UTC|GMT|[A-Z]{2,5})([+-]\d+)?$/.test(title)) out.push({ rule: "time-title", el: A.label(t), value: `title "${title}" has no time zone` });
    }
    // The next step is a button or a link in the empty state, or in the toolbar just above it (New token).
    for (const empty of scope().querySelectorAll("[data-empty-state]")) {
      const toolbar = empty.previousElementSibling;
      const step = empty.querySelector("a[href], button") ?? (toolbar && !toolbar.matches("p, nav") ? toolbar.querySelector("button") : null);
      if (A.visible(empty) && !step) out.push({ rule: "empty-no-step", el: A.label(empty.querySelector("h2") ?? empty), value: "an empty state with no next step" });
    }
    return out;
  };

  /** The open overlay is on top: the element at its centre and at each of its buttons belongs to it. */
  A.stacking = () => {
    const out = [];
    const o = A.overlay();
    if (!o) return out;
    // A button that the overlay's own scroll box has scrolled out of view is clipped, not covered. On a phone the sheet
    // starts below the page header, so such a button's centre can lie above the sheet, where the backdrop is: a false
    // finding (the Test button of the New sheet at 320 px). The scroll and clip rules cover clipped content.
    const inView = (el) => {
      const r = el.getBoundingClientRect();
      const x = (r.left + r.right) / 2;
      const y = (r.top + r.bottom) / 2;
      for (let a = el.parentElement; a && a !== o.parentElement; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const b = a.getBoundingClientRect();
        if (x < b.left || x > b.right || y < b.top || y > b.bottom) return false;
      }
      return true;
    };
    const points = [o, ...[...o.querySelectorAll("button")].filter((b) => A.visible(b) && inView(b))].map((el) => el.getBoundingClientRect());
    for (const r of points) {
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      if (hit && !o.contains(hit)) {
        out.push({ rule: "z-index", el: A.label(o), value: `${A.label(hit)} covers it at ${Math.round(r.left)},${Math.round(r.top)}` });
        break;
      }
    }
    return out;
  };

  /** A toast never covers a Save, Confirm or primary action. */
  A.toastOverlap = () => {
    const out = [];
    const viewport = document.querySelector('[aria-label="Notifications"]');
    const toasts = viewport ? [...viewport.children].filter(A.visible).map((t) => t.getBoundingClientRect()) : [];
    if (toasts.length === 0) return out;
    const primary = [...document.querySelectorAll('button[type="submit"], button.bg-accent, button.bg-danger, [role="alertdialog"] button')].filter((b) => A.visible(b) && !viewport.contains(b));
    // What the sticky header already hides does not count: a toast inside the header's band covers nothing new.
    const header = document.querySelector("header");
    const below = header && !A.overlay() ? header.getBoundingClientRect().bottom : -Infinity;
    for (const b of primary) {
      const r = b.getBoundingClientRect();
      for (const t of toasts) {
        const w = Math.min(r.right, t.right) - Math.max(r.left, t.left);
        const h = Math.min(r.bottom, t.bottom) - Math.max(r.top, t.top, below);
        if (w > 0 && h > 0) out.push({ rule: "toast-overlap", el: A.label(b), value: `a toast covers ${w.toFixed(0)}x${h.toFixed(0)}px of it` });
      }
    }
    return out;
  };

  /** The page's title names the screen: "<screen> · Prefbase", with the heading's text in it. */
  A.title = () => {
    const out = [];
    const t = document.title;
    const h1 = document.querySelector("h1")?.textContent.replace(/\s+/g, " ").trim();
    if (t === "Prefbase" || !t.endsWith(" · Prefbase")) out.push({ rule: "title", el: "document.title", value: `"${t}" does not name the screen` });
    else if (h1 && !t.includes(h1)) out.push({ rule: "title", el: "document.title", value: `"${t}" does not hold the heading "${h1}"` });
    return { findings: out, title: t };
  };

  /** One Tab stop: the focus ring is visible, not clipped and not under the sticky header or a toast. */
  A.focusStep = () => {
    const out = [];
    const el = document.activeElement;
    // A focus guard of Base UI's focus trap passes focus on: it is not a stop of its own.
    if (!el || el === document.body || el === document.documentElement || el.hasAttribute("data-base-ui-focus-guard")) return { out, done: true };
    const ringOf = (node) => {
      const ns = getComputedStyle(node);
      return { s: ns, width: ns.outlineStyle !== "none" ? parseFloat(ns.outlineWidth) || 0 : 0 };
    };
    // A ring may be drawn by a frame around the element, not by the element: the code editor's text area has no outline of its own, and
    // its frame draws it (`has-[textarea:focus-visible]`, Code.tsx). The ring is then the frame's, so both rules measure the frame.
    let holder = el;
    let { s, width } = ringOf(el);
    if (width === 0 && s.boxShadow === "none") {
      let a = el.parentElement;
      for (let up = 0; a && a !== document.body && up < 4; up++, a = a.parentElement) {
        const framed = ringOf(a);
        if (framed.width > 0) {
          holder = a;
          ({ s, width } = framed);
          break;
        }
      }
    }
    const r = holder.getBoundingClientRect();
    if (width === 0 && s.boxShadow === "none") out.push({ rule: "focus-visible", el: A.label(el), value: "no focus ring" });
    const grow = width > 0 ? (parseFloat(s.outlineOffset) || 0) + width : 0;
    const ring = { left: r.left - grow, top: r.top - grow, right: r.right + grow, bottom: r.bottom + grow };
    for (let a = holder.parentElement; a && a !== document.documentElement && a !== document.body; a = a.parentElement) {
      const as = getComputedStyle(a);
      const cx = as.overflowX !== "visible";
      const cy = as.overflowY !== "visible";
      if (!cx && !cy) continue;
      const ar = a.getBoundingClientRect();
      const left = ar.left + a.clientLeft;
      const top = ar.top + a.clientTop;
      // A box taller than the scrolling area that holds it (a code box in a short sheet on a phone) cannot show its whole ring: the
      // area scrolls to it. That is not a clipped ring, so a vertical cut counts only when the box would fit.
      const fitsY = holder.getBoundingClientRect().height + 2 * grow <= a.clientHeight;
      const cut = Math.max(cx ? left - ring.left : 0, cx ? ring.right - (left + a.clientWidth) : 0, cy && fitsY ? top - ring.top : 0, cy && fitsY ? ring.bottom - (top + a.clientHeight) : 0);
      if (cut > 0.5) {
        out.push({ rule: "focus-clip", el: A.label(el), value: `${cut.toFixed(1)}px of the ring cut by ${A.label(a)}` });
        break;
      }
    }
    // Hidden by something on top (the sticky header, a toast): the element at its own top edge is not itself.
    const header = document.querySelector("header");
    const probe = document.elementFromPoint((r.left + r.right) / 2, Math.max(0, r.top + 1));
    if (probe && !el.contains(probe) && !probe.contains(el) && (header?.contains(probe) || probe.closest('[aria-label="Notifications"]'))) {
      out.push({ rule: "focus-obscured", el: A.label(el), value: `its top edge is under ${A.label(probe)}` });
    }
    const overlay = A.overlay();
    const inside = overlay ? overlay.contains(el) : true;
    // The order: the stop before, measured now (after any scroll this stop caused), so both are in one frame. A jump up
    // and to the left is a visual order that differs from the Tab order. The wrap to the first stop is not one.
    const prev = A.prevFocus;
    if (prev && prev.isConnected && A.firstFocus !== el && !header?.contains(el) && !header?.contains(prev)) {
      const p = prev.getBoundingClientRect();
      if (r.top < p.top - 30 && r.left <= p.left) out.push({ rule: "tab-order", el: `${A.label(prev)} -> ${A.label(el)}`, value: `focus jumps ${(p.top - r.top).toFixed(0)}px up` });
    }
    A.prevFocus = el;
    const repeat = el.__auditSeen === true;
    el.__auditSeen = true;
    return { out, done: false, repeat, inside, label: A.label(el) };
  };
  /** Starts a new Tab walk. */
  A.resetFocusWalk = () => {
    A.prevFocus = undefined;
    document.querySelectorAll("*").forEach((el) => delete el.__auditSeen);
    // The first stop of the page or the overlay: focus wraps to it, which is not a jump.
    const root = A.overlay() ?? document.body;
    // The skip link counts: it is the first stop, though it shows only once it has focus.
    A.firstFocus = [...root.querySelectorAll("a[href], button:not(:disabled), input:not(:disabled), select, textarea, [tabindex]:not([tabindex='-1'])")].find(
      (f) => f.getClientRects().length > 0 && !f.hasAttribute("data-base-ui-focus-guard"),
    );
  };

  /** Marks up to `max` visible, enabled buttons and links for the hover check, and returns how many. */
  A.markHover = (max) => {
    document.querySelectorAll("[data-audit-hover]").forEach((el) => el.removeAttribute("data-audit-hover"));
    // The current tab is the page itself: it needs no hover state.
    const els = [...scope().querySelectorAll("button:not(:disabled), a[href]:not([aria-current='page'])")]
      .filter((el) => A.visible(el) && !el.closest(".sr-only") && el.getAttribute("href") !== "#main")
      .slice(0, max);
    els.forEach((el, i) => el.setAttribute("data-audit-hover", String(i)));
    return els.length;
  };
  /** What hover can change: the element's colours, border and underline, and its row's background. */
  A.hoverLook = (i) => {
    const el = document.querySelector(`[data-audit-hover="${i}"]`);
    if (!el) return "";
    const s = getComputedStyle(el);
    const row = el.closest("li");
    return [s.color, s.backgroundColor, s.borderColor, s.textDecorationLine, s.textDecorationThickness, row ? getComputedStyle(row).backgroundColor : ""].join("|");
  };

  /** Marks the first visible control whose accessible name matches, so Node can click it. */
  A.mark = (pattern, flags) => {
    document.querySelectorAll("[data-audit-trigger]").forEach((el) => el.removeAttribute("data-audit-trigger"));
    const re = flags === null ? null : new RegExp(pattern, flags);
    const name = (el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
    const el = [...scope().querySelectorAll('button, a[href], [role="button"]')].find((e) => A.visible(e) && !e.disabled && (re ? re.test(name(e)) : name(e) === pattern));
    if (!el) return false;
    el.setAttribute("data-audit-trigger", "");
    return true;
  };
}

// ---- The run ----

const opts = parseArgs(process.argv.slice(2));
const require = createRequire(import.meta.url);
const axeSource = await readFile(require.resolve("axe-core/axe.min.js"), "utf8");
const out = resolve(opts.out);
await mkdir(join(out, "shots"), { recursive: true });

/** @type {{ rule: string, screen: string, width: number|string, theme: string, el: string, value: string }[]} */
const findings = [];
const note = (screen, width, theme, list) => {
  for (const f of list) findings.push({ screen, width, theme, ...f });
};
const skipped = [];
const shots = [];

// With no path, Playwright starts its own Chromium from its cache (full Chromium in the new headless mode, as Chrome for Testing was).
const executablePath = opts.chrome ?? process.env.CHROME_PATH;
// One browser per width, so the widths run side by side: one browser per process keeps keyboard focus simple.
// Every Chrome start copies the app unless MacAppCodeSignClone is off (root CLAUDE.md section 5).
const browsers = new Set();
async function launch() {
  const b = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: "chromium" }), headless: true, args: ["--disable-features=MacAppCodeSignClone"] });
  browsers.add(b);
  return b;
}
const closeAll = () => Promise.all([...browsers].map((b) => b.close().catch(() => undefined)));
const stop = () => void closeAll().finally(() => process.exit(130));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  const browser = await launch();
  const auth = await credentials(opts.base);
  const api = apiClient(opts.base, auth);
  let screens = await discover(api);
  if (opts.screens) screens = screens.filter((s) => opts.screens.includes(s.id));
  const host = new URL(opts.base).hostname;
  const consoleErrors = [];
  /** Names the screen a page is on, for the findings and the console errors it logs. */
  const track = (page, screen, theme) => Object.assign(page.audit, { screen, theme });

  /**
   * A page in a context of its own, signed in as the admin (the session cookie, or nothing when a proxy's headers sign in).
   * Playwright takes the viewport, the touch screen and the colour scheme as context options. `signedOut` leaves the cookie out.
   * Close the page with `page.context().close()`.
   */
  async function newPage(b, width, theme, signedOut = false) {
    const coarse = width < COARSE_BELOW;
    const context = await b.newContext({
      viewport: { width, height: HEIGHT[width] ?? 900 },
      isMobile: coarse,
      hasTouch: coarse,
      deviceScaleFactor: 1,
      colorScheme: theme,
      extraHTTPHeaders: auth.headers,
    });
    if (auth.cookie && !signedOut) await context.addCookies([{ name: "prefbase_session", value: auth.cookie, domain: host, path: "/", httpOnly: true, sameSite: "Strict" }]);
    const page = await context.newPage();
    page.audit = { screen: "", width, theme, expectErrors: false, inflight: new Set(), lastActivity: Date.now() };
    await page.addInitScript(auditLib);
    const where = () => ({ screen: page.audit.screen, width: page.audit.width, theme: page.audit.theme });
    page.on("console", (msg) => {
      if (msg.type() === "error" && !page.audit.expectErrors) consoleErrors.push({ ...where(), text: msg.text() });
    });
    page.on("pageerror", (err) => consoleErrors.push({ ...where(), text: String(err) }));
    // Playwright's "networkidle" waits 500 ms. The audit counts the requests itself, to wait the 150 ms it always waited.
    const done = (req) => {
      page.audit.inflight.delete(req);
      page.audit.lastActivity = Date.now();
    };
    page.on("request", (req) => {
      page.audit.inflight.add(req);
      page.audit.lastActivity = Date.now();
    });
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    return page;
  }

  /** Waits until no request has been in flight for 150 ms, for at most 10 s. */
  async function networkIdle(page) {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const { inflight, lastActivity } = page.audit;
      if (inflight.size === 0 && Date.now() - lastActivity >= 150) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async function settle(page) {
    await networkIdle(page);
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"], svg[class*="animate-spin"]'), undefined, { timeout: 10_000 }).catch(() => undefined);
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
  }

  async function shot(page, width, theme, name, fullPage) {
    const dir = join(out, "shots", `${width}-${theme}`);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${name}.png`);
    await page.screenshot({ path, fullPage });
    shots.push({ width, theme, name, path });
  }

  async function axe(page) {
    await page.evaluate((src) => {
      if (window.axe === undefined) (0, eval)(src);
    }, axeSource);
    const result = await page.evaluate(async () => {
      // An open sheet, dialog or menu lives in a portal outside the landmarks, as the dialog pattern has it.
      const rules = window.__audit.overlay() ? { region: { enabled: false } } : {};
      const r = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] }, rules, resultTypes: ["violations"] });
      // A target that the page has scrolled under the sticky header is not a defect. axe reports it as "partially
      // obscured" with the visible strip as its size, but the header covers it only while the page is scrolled there: an opening
      // editor scrolls its row into view and leaves the card above it half under the header (the Publish button of a pending
      // revision, 80 x 12 px visible). Such a target is skipped when its top edge is above the header's bottom edge, so the
      // rule still fails a target that a fixed layer covers with its own top edge below the header.
      const headerBottom = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
      const scrolledUnderHeader = (v, n) => {
        if (v.id !== "target-size" || !n.any.some((a) => a.data?.messageKey === "partiallyObscured") || n.target.length !== 1) return false;
        const el = document.querySelector(n.target[0]);
        return el !== null && el.getBoundingClientRect().top < headerBottom;
      };
      return r.violations.flatMap((v) => v.nodes.filter((n) => !scrolledUnderHeader(v, n)).map((n) => ({ rule: `axe:${v.id}`, el: n.target.join(" "), value: n.failureSummary?.split("\n")[1]?.trim() ?? v.help })));
    });
    return result;
  }

  async function measure(page, coarse, withAxe) {
    const list = await page.evaluate((c) => {
      const A = window.__audit;
      // What the Content-Security-Policy blocked since the last measure (a lazy chunk, an inline style).
      const csp = A.csp.splice(0).map((v) => ({ rule: "csp", el: "document", value: v }));
      return [...A.overflow(), ...A.scrollY(), ...A.align(), ...A.chevrons(), ...A.sizes(c), ...A.contrast(), ...A.truncation(), ...A.disabled(), ...A.details(), ...A.stacking(), ...A.toastOverlap(), ...csp];
    }, coarse);
    return withAxe ? [...list, ...(await axe(page))] : list;
  }

  /** Tabs through the page (or the open overlay): ring, clipping, the sticky header, order, and the focus trap. */
  async function tabWalk(page, inOverlay) {
    const list = [];
    await page.evaluate(() => window.__audit.resetFocusWalk());
    for (let i = 0; i < 160; i++) {
      await page.keyboard.press("Tab");
      // A person cannot press Tab twice in one frame. Base UI moves focus off its focus guards in the next one.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const step = await page.evaluate(() => window.__audit.focusStep());
      if (process.env.AUDIT_DEBUG) console.log(i, step.done ? "(none)" : `${step.label} inside=${step.inside}`);
      if (step.done) continue;
      if (step.repeat) break;
      list.push(...step.out);
      if (inOverlay && !step.inside) list.push({ rule: "focus-trap", el: step.label, value: "focus left the open sheet" });
    }
    return list;
  }

  /** With a mouse, hovering a button or a link changes how it looks. */
  async function hoverCheck(page) {
    const list = [];
    const n = await page.evaluate(() => window.__audit.markHover(12));
    for (let i = 0; i < n; i++) {
      const before = await page.evaluate((k) => window.__audit.hoverLook(k), i);
      const handle = await page.$(`[data-audit-hover="${i}"]`);
      if (!handle) continue;
      await handle.hover({ timeout: 2000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      const after = await page.evaluate((k) => window.__audit.hoverLook(k), i);
      if (before !== "" && before === after) list.push({ rule: "hover-feedback", el: await page.evaluate((k) => window.__audit.label(document.querySelector(`[data-audit-hover="${k}"]`)), i), value: "hover changes nothing" });
    }
    await page.mouse.move(0, 0);
    return list;
  }

  async function open(page, overlay) {
    const pattern = overlay.trigger instanceof RegExp ? overlay.trigger.source : overlay.trigger;
    const flags = overlay.trigger instanceof RegExp ? overlay.trigger.flags : null;
    if (!(await page.evaluate(([p, f]) => window.__audit.mark(p, f), [pattern, flags]))) return false;
    await page.click("[data-audit-trigger]");
    // Puppeteer's waitForSelector waited for the element to exist. Playwright's waits for it to show, so `attached` keeps the old rule.
    if (overlay.kind === "editor") await page.waitForSelector("form[data-value-editor]", { state: "attached", timeout: 5000 }).catch(() => undefined);
    // A test run of function code, or an audit row's stored change, shows in the page: no overlay opens.
    else if (overlay.kind === "panel") await page.waitForSelector(overlay.waitFor ?? "[data-function-result]", { state: "attached", timeout: 15_000 }).catch(() => undefined);
    else await page.waitForFunction(() => window.__audit.overlay() !== undefined, undefined, { timeout: 5000 }).catch(() => undefined);
    await settle(page);
    // A variant of a form: choose options in its selects (by label) and turn on switches (by label) first.
    for (const [label, value] of overlay.select ?? []) {
      const found = await page.evaluate((text) => {
        document.querySelectorAll("[data-audit-select]").forEach((el) => el.removeAttribute("data-audit-select"));
        const l = [...(window.__audit.overlay() ?? document).querySelectorAll("label")].find((x) => x.textContent.trim().startsWith(text));
        const control = l?.htmlFor ? document.getElementById(l.htmlFor) : l?.querySelector("select");
        control?.setAttribute("data-audit-select", "");
        return control !== null && control !== undefined;
      }, label);
      if (found) await page.selectOption("[data-audit-select]", value);
    }
    for (const label of overlay.toggle ?? []) {
      await page.evaluate((text) => {
        const l = [...(window.__audit.overlay() ?? document).querySelectorAll("label")].find((x) => x.textContent.trim().startsWith(text));
        l?.querySelector('[role="switch"]')?.setAttribute("data-audit-select", "");
      }, label);
      await page.click('[role="switch"][data-audit-select]').catch(() => undefined);
      await page.evaluate(() => document.querySelectorAll("[data-audit-select]").forEach((el) => el.removeAttribute("data-audit-select")));
    }
    // A radio choice: [the legend of its fieldset, the option's label], such as "From a function" for the default. A
    // choice that is not there is named in the output, so a variant never passes without the state it is for.
    for (const [group, option] of overlay.choose ?? []) {
      const found = await page.evaluate(
        ([g, o]) => {
          const set = [...(window.__audit.overlay() ?? document).querySelectorAll("fieldset")].find((f) => f.querySelector(":scope > legend")?.textContent.trim().startsWith(g));
          const l = [...(set?.querySelectorAll("label") ?? [])].find((x) => x.textContent.trim().startsWith(o));
          l?.querySelector('input[type="radio"]')?.setAttribute("data-audit-select", "");
          return l !== undefined;
        },
        [group, option],
      );
      if (found) await page.click('input[type="radio"][data-audit-select]');
      else if (!skipped.includes(`${overlay.trigger}: no choice ${option} in ${group}`)) skipped.push(`${overlay.trigger}: no choice ${option} in ${group}`);
      await page.evaluate(() => document.querySelectorAll("[data-audit-select]").forEach((el) => el.removeAttribute("data-audit-select")));
    }
    if (overlay.select || overlay.toggle || overlay.choose) await settle(page);
    // Then press buttons in the overlay by their accessible name, such as a test run. The trigger keeps its mark, so the
    // focus-return check still knows it.
    for (const name of overlay.click ?? []) {
      const found = await page.evaluate((text) => {
        const b = [...(window.__audit.overlay() ?? document).querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent.trim()) === text);
        b?.setAttribute("data-audit-click", "");
        return b !== undefined;
      }, name);
      if (!found) continue;
      await page.click("[data-audit-click]");
      await page.evaluate(() => document.querySelector("[data-audit-click]")?.removeAttribute("data-audit-click"));
      // A test run of function code, or a dry run of a migration or a replace.
      await page.waitForSelector("[data-function-result], [data-dry-run]", { state: "attached", timeout: 15_000 }).catch(() => undefined);
      await settle(page);
    }
    return true;
  }

  // The matrix: each width and theme, each screen, then each overlay of the screen.
  const titles = new Map();
  async function runWidth(width) {
    const b = await launch();
    for (const theme of opts.themes) {
      const page = await newPage(b, width, theme);
      const coarse = width < COARSE_BELOW;
      const first = theme === opts.themes[0];
      for (const screen of screens) {
        track(page, screen.id, theme);
        page.audit.expectErrors = screen.missing === true;
        await page.goto(new URL(screen.path, opts.base).href, { waitUntil: "domcontentloaded" });
        await settle(page);
        if (await page.$('h1:has-text("Sign in")')) {
          skipped.push(`${screen.id}: the session ended`);
          continue;
        }
        note(screen.id, width, theme, await measure(page, coarse, true));
        await shot(page, width, theme, screen.id, true);
        if (first) {
          const t = await page.evaluate(() => window.__audit.title());
          note(screen.id, width, "-", t.findings);
          if (!titles.has(screen.id)) titles.set(screen.id, t.title);
          note(screen.id, width, "-", await tabWalk(page, false));
          if (!coarse) note(screen.id, width, "-", await hoverCheck(page));
        }
        for (const overlay of screen.overlays) {
          const name = `${screen.id}+${String(overlay.trigger).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()}${overlay.variant ? `+${overlay.variant}` : ""}`;
          track(page, name, theme);
          await page.goto(new URL(screen.path, opts.base).href, { waitUntil: "domcontentloaded" });
          await settle(page);
          if (!(await open(page, overlay))) {
            if (first && width === opts.widths[0]) skipped.push(`${name}: no control named ${overlay.trigger}`);
            continue;
          }
          note(name, width, theme, await measure(page, coarse, true));
          await shot(page, width, theme, name, overlay.kind === "editor" || overlay.kind === "panel");
          if (!first || overlay.kind === "editor" || overlay.kind === "panel") continue;
          // The keyboard: the focus stays in the overlay, Enter submits, Escape closes and focus returns to the trigger.
          // A menu is no focus trap: Tab closes it (the WAI-ARIA menu pattern).
          if (overlay.kind !== "menu") note(name, width, "-", await tabWalk(page, true));
          if (overlay.enter) {
            // The empty form gets the server's refusal: a 4xx in the console is expected here.
            page.audit.expectErrors = true;
            const before = await page.evaluate(() => document.querySelectorAll('[role="alert"]').length);
            let sent = false;
            const onRequest = (req) => {
              if (req.method() !== "GET" && req.url().includes("/api/")) sent = true;
            };
            page.on("request", onRequest);
            const typed = await page.evaluate(() => {
              const box = window.__audit.overlay()?.querySelector('input:not([type]), input[type="text"], input[type="search"]');
              if (!box) return false;
              box.focus();
              return true;
            });
            if (typed) {
              await page.keyboard.press("Enter");
              await settle(page);
              const after = await page.evaluate(() => document.querySelectorAll('[role="alert"]').length);
              if (!sent && after <= before) note(name, width, "-", [{ rule: "enter-submits", el: "the first text box", value: "Enter sent nothing and showed nothing" }]);
            }
            page.off("request", onRequest);
            page.audit.expectErrors = false;
          }
          await page.keyboard.press("Escape");
          await settle(page);
          // Base UI moves focus back once the closing overlay has left the page.
          await page
            .waitForFunction(() => !document.querySelector('[role="dialog"]:not([aria-label="Notifications"] *), [role="alertdialog"], [role="menu"]'), undefined, { timeout: 2000 })
            .catch(() => undefined);
          const back = await page.evaluate(() => ({ open: window.__audit.overlay() !== undefined, focus: document.activeElement?.hasAttribute("data-audit-trigger") ?? false, at: window.__audit.label(document.activeElement) }));
          if (back.open) note(name, width, "-", [{ rule: "escape-closes", el: name, value: "Escape left it open" }]);
          else if (!back.focus) note(name, width, "-", [{ rule: "focus-return", el: name, value: `focus went to ${back.at}, not the trigger` }]);
        }
        if (screen.toastCheck && first) await toastScenario(page, screen, width);
        if (screen.tabsCheck && first && coarse) await tabsEdge(page, screen, width);
      }
      await page.context().close();
    }
    browsers.delete(b);
    await b.close();
  }
  // The toast scenario saves a value of a project-scope segment, and each width runs in its own Chrome at the same time. A save uses the
  // revision its page read, so a save of another width in between answers 412 "Changed elsewhere" and shows no toast. One
  // width at a time runs the scenario, from loading the page to its save, so each page reads the revision the last save left. It is
  // declared before the widths start: a `let` below them would not exist yet when the first width calls it.
  let toastTurn = Promise.resolve();
  const oneToastAtATime = (task) => {
    const run = toastTurn.then(task);
    toastTurn = run.catch(() => undefined);
    return run;
  };

  // At most --jobs widths at once (default: all).
  const queue = [...opts.widths];
  await Promise.all(
    Array.from({ length: Math.min(opts.jobs, queue.length) }, async () => {
      for (let w = queue.shift(); w !== undefined; w = queue.shift()) await runWidth(w);
    }),
  );

  /** At the toasts' corner: save a value, then open the next row's editor low in the viewport while the toast shows. */
  function toastScenario(page, screen, width) {
    return oneToastAtATime(() => toastScenarioAlone(page, screen, width));
  }

  async function toastScenarioAlone(page, screen, width) {
    const name = `${screen.id}+toast`;
    track(page, name, "-");
    await page.goto(new URL(screen.path, opts.base).href, { waitUntil: "domcontentloaded" });
    await settle(page);
    const lowAndClick = async (index) => {
      const ok = await page.evaluate((i) => {
        const buttons = [...document.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") ?? "").startsWith("Edit value of ") && window.__audit.visible(b));
        const b = buttons[i];
        if (!b) return false;
        document.querySelectorAll("[data-audit-trigger]").forEach((el) => el.removeAttribute("data-audit-trigger"));
        b.setAttribute("data-audit-trigger", "");
        const row = b.closest("li") ?? b;
        window.scrollBy(0, row.getBoundingClientRect().bottom - (innerHeight - 150));
        return true;
      }, index);
      if (!ok) return false;
      await page.click("[data-audit-trigger]");
      await settle(page);
      return true;
    };
    if (!(await lowAndClick(0))) return skipped.push(`${name}: no value to edit`);
    await page.click('form button[type="submit"]');
    await page.waitForSelector('[aria-label="Notifications"] > *', { state: "attached", timeout: 5000 }).catch(() => undefined);
    if (!(await lowAndClick(1))) return skipped.push(`${name}: no second value to edit`);
    const list = await page.evaluate(() => window.__audit.toastOverlap());
    if ((await page.$('[aria-label="Notifications"] > *')) === null) list.push({ rule: "toast-overlap", el: "the toast", value: "no toast showed after Save, so the check did not run" });
    note(name, width, "-", list);
    await shot(page, width, "light", name, false);
  }

  /** On a phone the tab row scrolls: the active tab is in view and a fade marks the hidden side. */
  async function tabsEdge(page, screen, width) {
    const list = await page.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Project sections"]');
      const active = nav?.querySelector('[aria-current="page"]');
      if (!nav || !active) return [{ rule: "tabs-edge", el: "nav", value: "no tab row" }];
      const out = [];
      const n = nav.getBoundingClientRect();
      const a = active.getBoundingClientRect();
      if (a.left < n.left - 0.5 || a.right > n.right + 0.5) out.push({ rule: "tabs-edge", el: window.__audit.label(active), value: `the active tab is ${Math.max(n.left - a.left, a.right - n.right).toFixed(0)}px out of view` });
      if (nav.scrollWidth > nav.clientWidth + 1 && getComputedStyle(nav).maskImage === "none") out.push({ rule: "tabs-edge", el: "nav", value: "the row scrolls, and nothing marks the hidden tabs" });
      return out;
    });
    note(`${screen.id}+tabs`, width, "-", list);
  }

  // ---- Once per run, at 375 and 1280 when they are in the list. ----
  const onceWidths = opts.widths.filter((w) => w === 375 || w === 1280);
  for (const width of onceWidths.length > 0 ? onceWidths : opts.widths.slice(0, 1)) {
    const page = await newPage(browser, width, "light");
    track(page, "once", "light");

    // The theme menu, for real: Dark, Light, then System with a dark device. Both dark copies of the tokens match.
    await page.goto(new URL("/", opts.base).href, { waitUntil: "domcontentloaded" });
    await settle(page);
    const pick = async (choice) => {
      await page.evaluate(() => window.__audit.mark("account menu$", ""));
      await page.click("[data-audit-trigger]");
      await page.waitForSelector('[role="menuitemradio"]', { state: "attached", timeout: 5000 });
      await page.locator('[role="menuitemradio"]', { hasText: choice }).first().click();
      await page.keyboard.press("Escape");
      await settle(page);
      return page.evaluate(() => ({ theme: document.documentElement.dataset.theme ?? "system", bg: window.__audit.rgba(getComputedStyle(document.body).backgroundColor) }));
    };
    const dark = await pick("Dark");
    const light = await pick("Light");
    await page.emulateMedia({ colorScheme: "dark" });
    const system = await pick("System");
    const isDark = (c) => c.r + c.g + c.b < 150;
    if (dark.theme !== "dark" || !isDark(dark.bg)) note("theme-menu", width, "dark", [{ rule: "theme-menu", el: "Dark", value: `data-theme ${dark.theme}, background ${JSON.stringify(dark.bg)}` }]);
    if (light.theme !== "light" || isDark(light.bg)) note("theme-menu", width, "light", [{ rule: "theme-menu", el: "Light", value: `data-theme ${light.theme}` }]);
    if (system.theme !== "system" || !isDark(system.bg)) note("theme-menu", width, "dark", [{ rule: "theme-menu", el: "System", value: `data-theme ${system.theme} on a dark device` }]);
    const tokens = () =>
      page.evaluate(() => {
        const names = [...document.styleSheets].flatMap((sh) => [...sh.cssRules]).flatMap((r) => (r.cssRules ? [...r.cssRules] : [r])).flatMap((r) => (r.style ? [...r.style] : [])).filter((p) => p.startsWith("--") && !p.startsWith("--tw"));
        const s = getComputedStyle(document.documentElement);
        return Object.fromEntries([...new Set(names)].map((n) => [n, s.getPropertyValue(n).trim()]));
      });
    const viaMedia = await tokens();
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    const viaAttr = await tokens();
    await page.evaluate(() => delete document.documentElement.dataset.theme);
    const differ = Object.keys(viaMedia).filter((k) => viaMedia[k] !== viaAttr[k] && !k.startsWith("--font"));
    if (differ.length > 0) note("theme-tokens", width, "dark", [{ rule: "theme-tokens", el: ":root", value: `the two dark copies differ in ${differ.join(", ")}` }]);

    // Reduced motion: a sheet opens with no transition.
    await page.emulateMedia({ reducedMotion: "reduce" });
    if (await open(page, { trigger: "New project" })) {
      const moving = await page.evaluate(() => {
        const o = window.__audit.overlay();
        const moves = (el) => {
          const s = getComputedStyle(el);
          return s.transitionProperty !== "none" && s.transitionDuration.split(",").some((d) => parseFloat(d) > 0);
        };
        return [o, o?.previousElementSibling].filter(Boolean).filter(moves).map(window.__audit.label);
      });
      if (moving.length > 0) note("reduced-motion", width, "light", [{ rule: "reduced-motion", el: moving.join(", "), value: "moves although the device asks for reduced motion" }]);
      await page.keyboard.press("Escape");
    }
    await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" });

    // The favicon answers.
    const icon = await page.evaluate(async () => {
      const href = document.querySelector('link[rel="icon"]')?.getAttribute("href");
      if (!href) return "no icon link";
      const res = await fetch(href);
      return res.ok && (res.headers.get("content-type") ?? "").includes("svg") ? "" : `${href}: ${res.status} ${res.headers.get("content-type")}`;
    });
    if (icon !== "") note("favicon", width, "-", [{ rule: "favicon", el: "link[rel=icon]", value: icon }]);

    if (screens.some((s) => s.id === "helm-preferences")) {
      const helm = new URL(projectPath("helm"), opts.base).href;
      // Loading: slow answers show a skeleton or a spinner, never a blank page.
      track(page, "loading", "light");
      // Playwright has no network throttle: the DevTools command that Puppeteer's emulateNetworkConditions sent. -1 means no cap.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 1200, downloadThroughput: -1, uploadThroughput: -1 });
      await page.goto(helm, { waitUntil: "domcontentloaded" });
      let sawStatus = false;
      for (let i = 0; i < 40 && !sawStatus; i++) {
        sawStatus = await page.evaluate(() => document.querySelector('[role="status"]') !== null).catch(() => false);
        if (!sawStatus) await new Promise((r) => setTimeout(r, 100));
      }
      if (sawStatus) await shot(page, width, "light", "loading", false);
      else note("loading", width, "light", [{ rule: "loading-state", el: "main", value: "no skeleton or spinner while the page loads" }]);
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await settle(page);

      // Scroll restoration: back from a preference returns to the same place in the list.
      track(page, "scroll-restore", "light");
      await page.goto(helm, { waitUntil: "domcontentloaded" });
      await settle(page);
      const y = await page.evaluate(() => {
        window.scrollTo(0, Math.min(900, document.documentElement.scrollHeight - innerHeight));
        const link = [...document.querySelectorAll('a[href*="/preferences/"]')].find((a) => {
          const r = a.getBoundingClientRect();
          return r.top > innerHeight / 3 && r.bottom < innerHeight;
        });
        link?.setAttribute("data-audit-trigger", "");
        return link ? scrollY : -1;
      });
      if (y > 0) {
        await page.click("[data-audit-trigger]");
        await page.waitForFunction(() => location.pathname.split("/").length > 4, undefined, { timeout: 5000 });
        await settle(page);
        // A new page takes focus on its heading, also when its code and data loaded after the click.
        const focused = await page.evaluate(() => document.activeElement?.tagName ?? "");
        if (focused !== "H1") note("focus-heading", width, "light", [{ rule: "focus-heading", el: "preference page", value: `focus is on ${focused}, not the page's heading` }]);
        await page.goBack({ waitUntil: "domcontentloaded" });
        await settle(page);
        const back = await page.evaluate(() => scrollY);
        if (Math.abs(back - y) > 2) note("scroll-restore", width, "light", [{ rule: "scroll-restore", el: "window", value: `back to the list at ${back}px, it was at ${y}px` }]);
        // Forward to a page that was never scrolled starts at its top.
        await page.goForward({ waitUntil: "domcontentloaded" });
        await settle(page);
        const forward = await page.evaluate(() => scrollY);
        if (forward > 2) note("scroll-restore", width, "light", [{ rule: "scroll-restore", el: "window", value: `forward to the preference at ${forward}px, not at its top` }]);
        // Back, then a click at once, while the list still restores its place: the new page starts at its top.
        await page.goBack({ waitUntil: "domcontentloaded" });
        const link = await page.waitForSelector('a[href*="/preferences/"]', { state: "visible", timeout: 5000 }).catch(() => null);
        if (link) {
          await link.click();
          await page.waitForFunction(() => location.pathname.split("/").length > 4, undefined, { timeout: 5000 });
          await settle(page);
          const after = await page.evaluate(() => scrollY);
          if (after > 2) note("scroll-restore", width, "light", [{ rule: "scroll-restore", el: "window", value: `a click during Back's restore left the new page at ${after}px` }]);
        }
      }
      // From the projects screen, a project's page (a lazy chunk on a fresh load) takes focus on its heading.
      await page.goto(new URL("/", opts.base).href, { waitUntil: "domcontentloaded" });
      await settle(page);
      await page.click('a[href="/projects/helm"]');
      await settle(page);
      const onProject = await page.evaluate(() => document.activeElement?.tagName ?? "");
      if (onProject !== "H1") note("focus-heading", width, "light", [{ rule: "focus-heading", el: "project page", value: `focus is on ${onProject}, not the page's heading` }]);

      // Offline: the server stops answering mid-session. The audit drops the requests that match `blocked`.
      track(page, "offline", "light");
      page.audit.expectErrors = true;
      let blocked = /^$/;
      const onRoute = (route) => {
        if (blocked.test(new URL(route.request().url()).pathname)) void route.abort("internetdisconnected");
        else void route.continue();
      };
      await page.route("**/*", onRoute);
      const alertOf = () => page.evaluate(() => ({ alert: document.querySelector('[role="alert"]')?.textContent ?? "", h1: document.querySelector("h1")?.textContent ?? "", buttons: [...document.querySelectorAll("button")].map((b) => b.textContent.trim()) }));
      // 1. A tab whose data does not load shows the error with Try again.
      await page.goto(helm, { waitUntil: "domcontentloaded" });
      await settle(page);
      blocked = /^\/api\//;
      await page.locator('nav[aria-label="Project sections"]').getByText("Users").first().click();
      await page.waitForSelector('[role="alert"]', { state: "attached", timeout: 5000 }).catch(() => undefined);
      const tab = await alertOf();
      if (!tab.alert.includes("did not answer") || !tab.buttons.includes("Try again")) note("offline", width, "light", [{ rule: "offline-state", el: "Users tab", value: `shows "${tab.alert.slice(0, 80)}" ${tab.buttons.includes("Try again") ? "with" : "without"} Try again` }]);
      await shot(page, width, "light", "offline-tab", false);
      // 2. A reload while the API is down shows the app's error, and Try again brings the app back.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[role="alert"]', { state: "attached", timeout: 5000 }).catch(() => undefined);
      await shot(page, width, "light", "offline-reload", false);
      blocked = /^$/;
      const retry = await page.$('button:has-text("Try again")');
      if (retry) {
        await retry.click();
        await settle(page);
        if ((await alertOf()).h1 === "") note("offline", width, "light", [{ rule: "offline-state", el: "Try again", value: "the app did not come back once the server answered" }]);
      } else note("offline", width, "light", [{ rule: "offline-state", el: "reload", value: "a reload with the API down shows no Try again" }]);
      // 3. A screen whose code cannot load (a lazy chunk) shows an error, never a blank page.
      await page.goto(new URL("/", opts.base).href, { waitUntil: "domcontentloaded" });
      await settle(page);
      blocked = /^\/assets\//;
      await page.locator('a[href="/projects/helm"]').click();
      await new Promise((r) => setTimeout(r, 1500));
      const chunk = await alertOf();
      if (chunk.h1 === "" && chunk.alert === "") note("offline", width, "light", [{ rule: "offline-state", el: "lazy screen", value: "a screen whose code did not load is blank" }]);
      await shot(page, width, "light", "offline-chunk", false);
      blocked = /^$/;
      await page.unroute("**/*", onRoute);
      page.audit.expectErrors = false;
    }
    await page.context().close();
  }

  // The sign-in screen, in a context with no session.
  if (auth.cookie && (opts.screens === undefined || opts.screens.includes("sign-in"))) {
    for (const width of opts.widths) {
      for (const theme of opts.themes) {
        const page = await newPage(browser, width, theme, true);
        const coarse = width < COARSE_BELOW;
        track(page, "sign-in", theme);
        // Signed out, GET /api/admin/me answers 401 and GET /api/admin/setup 404: the console logs both, as expected.
        page.audit.expectErrors = true;
        await page.goto(new URL("/sign-in", opts.base).href, { waitUntil: "domcontentloaded" });
        await settle(page);
        note("sign-in", width, theme, await measure(page, coarse, true));
        if (theme === opts.themes[0]) note("sign-in", width, "-", (await page.evaluate(() => window.__audit.title())).findings);
        await shot(page, width, theme, "sign-in", true);
        await page.context().close();
      }
    }
  }

  // Titles: two screens never share one. One page with other filters in its query (/audit?project=none) is one screen.
  const byTitle = new Map();
  for (const [id, t] of titles) byTitle.set(t, [...(byTitle.get(t) ?? []), id]);
  const pagePath = (id) => screens.find((s) => s.id === id)?.path.split("?")[0];
  const onePage = (ids) => ids.every((id) => pagePath(id) === pagePath(ids[0]));
  for (const [t, ids] of byTitle) if (ids.length > 1 && !ids.every((id) => id.startsWith("empty-")) && !onePage(ids)) note(ids.join(", "), "-", "-", [{ rule: "title-unique", el: "document.title", value: `"${t}" names ${ids.length} screens` }]);
  for (const e of consoleErrors) note(e.screen, e.width, e.theme, [{ rule: "console-error", el: "console", value: e.text.slice(0, 160) }]);

  // Contact sheets: one image per width and theme, every screen side by side.
  const sheetPage = await browser.newPage();
  const groups = new Map();
  for (const s of shots) groups.set(`${s.width}-${s.theme}`, [...(groups.get(`${s.width}-${s.theme}`) ?? []), s]);
  for (const [key, list] of groups) {
    const width = list[0].width;
    const thumb = width < 640 ? 240 : 420;
    // Each screenshot at the thumbnail's width, cut at the bottom: the top of a page shows most of its layout.
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:16px;font:12px system-ui;background:#888}div{display:grid;grid-template-columns:repeat(auto-fill,${thumb}px);gap:12px;align-items:start}figure{margin:0;background:#fff;max-height:${Math.round(thumb * (width < 640 ? 2.4 : 1))}px;overflow:hidden;position:relative}img{display:block;width:${thumb}px;height:auto}figcaption{position:absolute;left:0;bottom:0;padding:2px 4px;background:#ffe;font-weight:600}</style><div>${list
      .map((s) => `<figure><img src="${pathToFileURL(s.path).href}"><figcaption>${s.name}</figcaption></figure>`)
      .join("")}</div>`;
    const file = join(out, `contact-${key}.html`);
    await writeFile(file, html);
    await sheetPage.setViewportSize({ width: 6 * (thumb + 12) + 32, height: 800 });
    await sheetPage.goto(pathToFileURL(file).href, { waitUntil: "load" });
    await sheetPage.screenshot({ path: join(out, `contact-${key}.png`), fullPage: true });
  }
} finally {
  await closeAll();
}

// ---- The report ----
// One row per finding, with the widths and themes where it showed merged.
const merged = new Map();
for (const f of findings) {
  const key = `${f.rule}|${f.screen}|${f.el}|${f.value}`;
  const m = merged.get(key) ?? { ...f, widths: new Set(), themes: new Set() };
  m.widths.add(String(f.width));
  m.themes.add(f.theme);
  merged.set(key, m);
}
const rows = [...merged.values()].sort((a, b) => a.rule.localeCompare(b.rule) || a.screen.localeCompare(b.screen));
const table = rows.map((r) => [r.screen, [...r.widths].join(","), [...r.themes].join(","), r.rule, r.el, r.value]);
const head = ["screen", "viewport", "theme", "rule", "element", "measured"];
const widthOf = (i) => Math.min(60, Math.max(head[i].length, ...table.map((row) => row[i].length)));
const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.slice(0, widthOf(i)).padEnd(widthOf(i)))).join(" | ");
const text = [line(head), ...table.map(line)].join("\n");
await writeFile(join(out, "findings.txt"), `${text}\n`);
await writeFile(join(out, "findings.json"), JSON.stringify(rows.map((r) => ({ ...r, widths: [...r.widths], themes: [...r.themes] })), null, 2));
console.log(rows.length === 0 ? "No findings." : text);
const counts = {};
for (const r of rows) counts[r.rule] = (counts[r.rule] ?? 0) + 1;
console.log(`\n${rows.length} findings${rows.length > 0 ? `: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}.`);
for (const s of skipped) console.log(`skipped ${s}`);
console.log(`Screenshots and contact sheets: ${out}`);
process.exitCode = rows.length > 0 ? 1 : 0;
