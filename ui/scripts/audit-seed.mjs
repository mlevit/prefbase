#!/usr/bin/env node
// Fills a fresh Prefbase server with the content the UI audit needs (scripts/audit.mjs).
//
//   PREFBASE_AUDIT_USER=audit PREFBASE_AUDIT_PASSWORD=<12+ characters> node ui/scripts/audit-seed.mjs --base http://127.0.0.1:<port>
//
// It runs only while the first-admin setup is open, so it never writes into a server that is in use. It makes that
// admin, then an admin token, and sends every other call with the token, except the calls that put function code in
// service: those need the setup session. It makes these projects:
// - helm: the definition file server/test/fixtures/definition/helm.json, then a draft, deprecations, retirements,
//   renames, three pending revisions (safe, widening, migrating), a done migration, a replace, project values, 12
//   users with values, and tokens.
// - stress: long content. A 64-character key, a 300-character description, a long enum, nested values, a segment of
//   40 preferences and 200 users.
// - media: options and default functions with no network: a stored value that is no longer on offer (project and
//   user), options that have not run, a failed default function, a draft and a pending revision of the code, and a
//   viewer's map with keys on offer, objects on offer and a bool with one value on offer.
// - audit-empty: nothing in it. audit-retired: a retired project. audit-deleted: made and deleted, so only its audit
//   rows are left, with no project (the Audit page at /audit?project=none).

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const base = args[args.indexOf("--base") + 1];
if (!args.includes("--base") || base === undefined) {
  console.error("usage: audit-seed.mjs --base http://127.0.0.1:<port>  (PREFBASE_AUDIT_USER and PREFBASE_AUDIT_PASSWORD set)");
  process.exit(2);
}
const user = process.env.PREFBASE_AUDIT_USER;
const password = process.env.PREFBASE_AUDIT_PASSWORD;
if (!user || !password) {
  console.error("Set PREFBASE_AUDIT_USER and PREFBASE_AUDIT_PASSWORD: the seed makes this admin.");
  process.exit(2);
}

let auth = {};

/** One request. A header set to null in `headers` is left out, such as the token's Authorization for a session call. */
async function call(method, path, body, headers = {}) {
  const merged = { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...auth, ...headers };
  for (const [name, value] of Object.entries(merged)) if (value === null) delete merged[name];
  const res = await fetch(new URL(path, base), {
    method,
    headers: merged,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data = text === "" ? null : JSON.parse(text);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return { data, res };
}
const admin = (method, path, body) => call(method, `/api/admin${path}`, body).then((r) => r.data);
const enc = encodeURIComponent;

// ---- The guard: a fresh server only. ----
const setup = await fetch(new URL("/api/admin/setup", base));
if (setup.status !== 200 || (await setup.json()).open !== true) {
  console.error("The first-admin setup is closed, so this server is in use. The seed runs only on a fresh database.");
  process.exit(1);
}
const made = await call("POST", "/api/admin/setup", { username: user, password });
const cookie = (made.res.headers.get("set-cookie") ?? "").split(";")[0];
// A cookie request must prove it is same-origin, so this one call sends Origin.
const created = await call("POST", "/api/admin/admin-tokens", { name: "ui-audit seed" }, { Cookie: cookie, Origin: new URL(base).origin });
auth = { Authorization: `Bearer ${created.data.token}` };

const DAY = 86_400_000;
const P = (project) => `/projects/${enc(project)}`;
const pref = (project, segment, key) => `${P(project)}/segments/${enc(segment)}/preferences/${enc(key)}`;

// ---- helm: a realistic project. ----
const here = dirname(fileURLToPath(import.meta.url));
const helmFile = JSON.parse(await readFile(join(here, "../../server/test/fixtures/definition/helm.json"), "utf8"));
const plan = await admin("POST", `${P("helm")}/definition/plan`, { definition: helmFile, createProject: true });
await admin("PUT", `${P("helm")}/definition`, { definition: helmFile, createProject: true, plan_hash: plan.plan_hash });
await admin("PATCH", P("helm"), { name: "Helm", description: "A control room: its supervisors, capture, disk and each person's view." });

const helmDefs = await admin("GET", `${P("helm")}/definitions`);
const keysOf = (segment) => helmDefs.preferences.filter((p) => p.segment === segment).map((p) => p.key);
const [sup1, sup2, sup3, sup4, sup5] = keysOf("supervisors");
const ui = keysOf("ui");

// A draft, then the lifecycle: deprecate (one with a sunset and a replacement), retire, rename.
await admin("POST", `${P("helm")}/segments/ui/preferences`, {
  key: "compact_sidebar",
  definition: { type: "bool", default: false, description: "Show the sidebar as icons only." },
});
await admin("POST", `${pref("helm", "supervisors", sup1)}/move`, { to: "deprecated", sunsetAt: Date.now() + 60 * DAY, replacedBy: { segment: "supervisors", key: sup2 } });
await admin("POST", `${pref("helm", "supervisors", sup3)}/move`, { to: "deprecated" });
await admin("POST", `${pref("helm", "supervisors", sup3)}/move`, { to: "retired" });
await admin("POST", `${pref("helm", "ui", ui[0])}/move`, { to: "deprecated" });
await admin("POST", `${pref("helm", "ui", ui[1])}/rename`, { newKey: `${ui[1]}_v2`, endsAt: Date.now() + 30 * DAY });
await admin("POST", `${pref("helm", "supervisors", sup4)}/rename`, { newKey: `${sup4}_renamed` });

// Stored values for the migrations below, so their dry runs have samples.
const [diskWarn, diskCrit] = ["warn", "crit"];
await admin("PATCH", `${P("helm")}/segments/disk/values`, { set: { [diskWarn]: 80, [diskCrit]: 97 } });

// Pending revisions: a safe one (the description), a widening one (a larger range) and a migrating one (a new type).
const usageDefs = helmDefs.preferences.filter((p) => p.segment === "usage");
const ranged = usageDefs.find((p) => p.definition.constraints?.max !== undefined) ?? usageDefs[0];
await admin("POST", `${pref("helm", "supervisors", sup5)}/revision`, { patch: { description: "Minutes between ticks. Lower values cost more API calls." }, note: "Clearer wording" });
await admin("POST", `${pref("helm", "usage", ranged.key)}/revision`, {
  patch: { constraints: { ...ranged.definition.constraints, max: (ranged.definition.constraints?.max ?? 100) * 10 } },
  note: "Allow a larger budget",
});
await admin("POST", `${pref("helm", "disk", diskWarn)}/revision`, { patch: { type: "string", default: "on", constraints: null } });

// A done migration (its undo shows for 30 days), and a replace that copies each write forward. Each runs its dry run,
// then confirms with the dry run's plan hash.
await admin("POST", `${pref("helm", "disk", diskCrit)}/revision`, { patch: { default: 90, constraints: { min: 50, max: 90 } }, note: "Never wait past 90%" });
const clamp = { converter: { kind: "clamp", onFail: "default" } };
const migration = await admin("POST", `${pref("helm", "disk", diskCrit)}/revision/migrate`, clamp);
await admin("POST", `${pref("helm", "disk", diskCrit)}/revision/migrate`, { ...clamp, confirm: migration.planHash });
const replace = { by: { segment: "supervisors", key: "issues_ask_after" }, sunsetAt: Date.now() + 60 * DAY };
const replacePlan = await admin("POST", `${pref("helm", "supervisors", "pr_ask_after")}/replace`, replace);
await admin("POST", `${pref("helm", "supervisors", "pr_ask_after")}/replace`, { ...replace, confirm: replacePlan.planHash });

// A retired segment: its only preference retired first.
await admin("POST", `${P("helm")}/segments`, { key: "legacy", scope: "project", description: "Settings of the first version." });
await admin("POST", `${P("helm")}/segments/legacy/preferences`, { key: "old_theme", definition: { type: "string", default: "classic" } });
await admin("POST", `${pref("helm", "legacy", "old_theme")}/publish`);
await admin("POST", `${pref("helm", "legacy", "old_theme")}/move`, { to: "deprecated" });
await admin("POST", `${pref("helm", "legacy", "old_theme")}/move`, { to: "retired" });
await admin("POST", `${P("helm")}/segments/legacy/retire`);

// Project values, and tokens: one read-write, one read-only that is revoked.
const models = helmDefs.preferences.filter((p) => p.segment === "models");
const stringModel = models.find((p) => p.definition.type === "string");
if (stringModel !== undefined) {
  const choice = stringModel.definition.constraints?.enum?.[1] ?? "claude-sonnet";
  await admin("PATCH", `${P("helm")}/segments/models/values`, { set: { [stringModel.key]: choice } });
}
await admin("PATCH", `${P("helm")}/segments/supervisors/values`, { set: { [sup2]: helmDefs.preferences.find((p) => p.key === sup2).definition.constraints?.enum?.at(-1) ?? 10 } });
const rw = await admin("POST", `${P("helm")}/tokens`, { name: "helm-server", scope: "rw" });
const ro = await admin("POST", `${P("helm")}/tokens`, { name: "dashboard (read only)", scope: "ro" });
await admin("DELETE", `${P("helm")}/tokens/${ro.id}`);

// Users: an app reads each one, and some save values.
const v1 = (method, path, body) => call(method, `/api/v1${path}`, body, { Authorization: `Bearer ${rw.token}` }).then((r) => r.data);
const people = ["alice@example.test", "bob@example.test", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy", "mallory", "trent"];
for (const id of people) await v1("GET", `${P("helm")}/users/${enc(id)}/segments/ui`);
const uiDefs = helmDefs.preferences.filter((p) => p.segment === "ui" && p.definition.type === "bool");
for (const id of people.slice(0, 4)) {
  if (uiDefs[0] !== undefined) await v1("PATCH", `${P("helm")}/users/${enc(id)}/segments/ui`, { set: { [uiDefs[0].key]: !uiDefs[0].definition.default } });
}

// ---- stress: long content. ----
const LONG_KEY = "very_long_preference_key_that_uses_all_sixty_four_characters_".padEnd(64, "x");
const LONG_TEXT =
  "This description is long on purpose. It checks that a row, a card and a sheet wrap a long text without pushing the page sideways, and that nothing clips it. ".repeat(2).slice(0, 300);
const ENUM = Array.from({ length: 18 }, (_, i) => `option-number-${i + 1}-with-a-rather-long-label`);
const many = Array.from({ length: 38 }, (_, i) => ({ key: `setting_${String(i + 1).padStart(2, "0")}`, type: "int", default: i, description: i % 3 === 0 ? LONG_TEXT : `Setting ${i + 1}` }));
const stressFile = {
  project: "stress",
  definition_version: 0,
  segments: [
    {
      key: "forty_preferences_in_one_segment",
      scope: "user",
      description: LONG_TEXT,
      preferences: [
        { key: LONG_KEY, type: "string", default: ENUM[0], constraints: { enum: ENUM }, description: LONG_TEXT },
        {
          key: "nested",
          type: "map",
          element: { type: "object", fields: { label: { type: "string", required: true }, size: { type: "int" }, visible: { type: "bool" } } },
          default: { header: { label: "A header with a long label that goes on", size: 3, visible: true }, footer: { label: "Footer", size: 1, visible: false } },
          description: "A map of objects.",
        },
        ...many,
      ],
    },
    {
      key: "site_configuration_with_a_long_segment_key_for_wrapping_tests",
      scope: "project",
      preferences: [
        { key: `${LONG_KEY.slice(0, 60)}_cfg`, type: "string", default: "https://example.test/a/rather/long/path/that/goes/on/and/on/to/test/wrapping/of/values", description: LONG_TEXT },
        { key: "tags", type: "list", element: { type: "string" }, default: ENUM.slice(0, 12) },
        { key: "limits", type: "map", element: { type: "int" }, default: { requests_per_minute: 1200, burst: 300, daily_budget_in_cents: 250000 } },
      ],
    },
  ],
};
const stressPlan = await admin("POST", `${P("stress")}/definition/plan`, { definition: stressFile, createProject: true });
await admin("PUT", `${P("stress")}/definition`, { definition: stressFile, createProject: true, plan_hash: stressPlan.plan_hash });
await admin("PATCH", P("stress"), {
  name: "Stress test project with a name long enough to wrap on a phone",
  description: LONG_TEXT,
});
const stressToken = await admin("POST", `${P("stress")}/tokens`, { name: "a-token-with-a-very-long-name-that-should-wrap-or-truncate-cleanly", scope: "rw" });
const sv1 = (method, path, body) => call(method, `/api/v1${path}`, body, { Authorization: `Bearer ${stressToken.token}` }).then((r) => r.data);
const seg = "forty_preferences_in_one_segment";
for (let i = 0; i < 200; i++) await sv1("GET", `${P("stress")}/users/${enc(`user-${String(i).padStart(3, "0")}@example.test`)}/segments/${seg}`);
const longUser = `${"long-user-id-".repeat(15)}end@example.test`;
await sv1("GET", `${P("stress")}/users/${enc(longUser)}/segments/${seg}`);
await sv1("PATCH", `${P("stress")}/users/${enc(longUser)}/segments/${seg}`, {
  set: { [LONG_KEY]: ENUM.at(-1), nested: { only: { label: "One entry with a label that is long enough to wrap", size: 99, visible: true } } },
});

// ---- media: options and default functions. ----
// Function code is defined, published and tested only in a person's session (an admin token gets 403
// function_needs_session), so those calls send the setup cookie and Origin. A refresh and a value write use the token.
const session = (method, path, body) => call(method, `/api/admin${path}`, body, { Cookie: cookie, Origin: new URL(base).origin, Authorization: null }).then((r) => r.data);
const GENRES_CODE = 'async function run(ctx) {\n  console.log("listing genres");\n  return [{ value: 28, label: "Action" }, { value: 18, label: "Drama" }];\n}\n';
const genres = { type: "list", element: { type: "int" }, default: [], functions: { options: { source: GENRES_CODE, fallback: [{ value: 28, label: "Action" }, { value: 35, label: "Comedy" }] } } };
const fnPref = async (segment, key, definition, publish = true) => {
  await session("POST", `${P("media")}/segments/${segment}/preferences`, { key, definition });
  if (publish) await session("POST", `${pref("media", segment, key)}/publish`);
};
await admin("POST", "/projects", { key: "media", name: "Media library", description: "Options from another service, and a computed default." });
await admin("POST", `${P("media")}/segments`, { key: "catalog", scope: "project", description: "What the whole library offers." });
await admin("POST", `${P("media")}/segments`, { key: "viewer", scope: "user", description: "Each viewer's own choices." });
// genres: the fallback offers Comedy, so the write of [28, 35] passes. The function's first run drops Comedy, so the
// stored value is then not on offer.
await fnPref("catalog", "genres", { ...genres, description: "The genres the library shows." });
await admin("PATCH", `${P("media")}/segments/catalog/values`, { set: { genres: [28, 35] } });
await admin("POST", `${pref("media", "catalog", "genres")}/functions/options/refresh`);
// size: a scalar with labelled options that has not run, so reads serve the fallback. Its pending revision changes the code.
const SIZE_CODE = 'async function run(ctx) {\n  return [{ value: "small", label: "Small" }, { value: "large", label: "Large" }];\n}\n';
await fnPref("catalog", "size", { type: "string", default: "small", functions: { options: { source: SIZE_CODE, ttlSeconds: 600, fallback: [{ value: "small", label: "Small" }, { value: "large", label: "Large" }] } } });
await session("POST", `${pref("media", "catalog", "size")}/revision`, {
  patch: { functions: { options: { source: SIZE_CODE.replace('"large", label: "Large" }', '"large", label: "Large" }, { value: "huge", label: "Huge" }'), ttlSeconds: 600, fallback: [{ value: "small", label: "Small" }, { value: "large", label: "Large" }] } } },
  note: "Offer a huge size",
});
// start_page: a default function whose run fails, so the card shows the error and reads serve the static default.
await fnPref("catalog", "start_page", { type: "string", default: "home", functions: { default: { source: 'async function run(ctx) {\n  throw new Error("no start page yet");\n}\n', ttlSeconds: 300 } } });
await admin("POST", `${pref("media", "catalog", "start_page")}/functions/default/refresh`);
// new_genres: a draft with an options function.
await fnPref("catalog", "new_genres", genres, false);
// viewer/favourite_genres: a viewer's stored item that the options no longer offer.
await fnPref("viewer", "favourite_genres", genres);
const mediaToken = await admin("POST", `${P("media")}/tokens`, { name: "media-app", scope: "rw" });
const mv1 = (method, path, body) => call(method, `/api/v1${path}`, body, { Authorization: `Bearer ${mediaToken.token}` }).then((r) => r.data);
// viewer/channels: a map whose options are its keys, with bool values. viewer/profiles: whole objects on offer.
// viewer/autoplay: a bool whose function offers one value. The fallbacks offer the key radio and the item Zed, so the
// viewer's write passes. The first runs drop both, so the stored values are then not on offer, and autoplay is fixed.
const CHANNELS_CODE = 'async function run(ctx) {\n  return [{ value: "news", label: "News" }, { value: "sport", label: "Sport" }, { value: "films", label: "Films" }];\n}\n';
await fnPref("viewer", "channels", { type: "map", element: { type: "bool" }, default: {}, functions: { options: { source: CHANNELS_CODE, fallback: [{ value: "news", label: "News" }, { value: "radio", label: "Radio" }] } } });
const PROFILE = { type: "object", fields: { name: { type: "string", required: true }, age: { type: "int" } } };
const PROFILES_CODE = 'async function run(ctx) {\n  return [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Bo", age: 2 } }];\n}\n';
await fnPref("viewer", "profiles", { type: "list", element: PROFILE, default: [], functions: { options: { source: PROFILES_CODE, fallback: [{ value: { name: "Ann", age: 4 }, label: "Ann" }, { value: { name: "Zed", age: 9 } }] } } });
await fnPref("viewer", "autoplay", { type: "bool", default: true, functions: { options: { source: 'async function run(ctx) {\n  return [{ value: true, label: "On" }];\n}\n', fallback: [true, false] } } });
await mv1("PATCH", `${P("media")}/users/${enc("viewer@example.test")}/segments/viewer`, {
  set: { favourite_genres: [35], channels: { news: true, radio: false }, profiles: [{ name: "Ann", age: 4 }, { name: "Zed", age: 9 }] },
});
for (const key of ["favourite_genres", "channels", "profiles", "autoplay"]) await admin("POST", `${pref("media", "viewer", key)}/functions/options/refresh`);

// ---- Two small projects: one empty, one retired. ----
await admin("POST", "/projects", { key: "audit-empty", name: "Empty project" });
await admin("POST", "/projects", { key: "audit-retired", name: "Retired project", description: "Retired, so everything is read-only." });
await admin("POST", `${P("audit-retired")}/segments`, { key: "main", scope: "user" });
await admin("POST", `${P("audit-retired")}/segments/main/preferences`, { key: "gone", definition: { type: "int", default: 1 } });
await admin("POST", `${pref("audit-retired", "main", "gone")}/publish`);
await admin("POST", `${pref("audit-retired", "main", "gone")}/move`, { to: "deprecated" });
await admin("POST", `${pref("audit-retired", "main", "gone")}/move`, { to: "retired" });
await admin("POST", `${P("audit-retired")}/retire`);
// A project that is deleted at once: /audit?project=none then holds its rows and a project.delete row.
await admin("POST", "/projects", { key: "audit-deleted", name: "Deleted project" });
await admin("DELETE", P("audit-deleted"), { confirm: "audit-deleted" });

console.log("Seeded helm, stress, media, audit-empty, audit-retired and a deleted project.");
