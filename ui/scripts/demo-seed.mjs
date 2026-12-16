#!/usr/bin/env node
// Fills a fresh Prefbase server with a realistic demo project for screenshots and the demo video (scripts/screenshots.mjs).
//
//   PREFBASE_DEMO_USER=maya PREFBASE_DEMO_PASSWORD=<12+ characters> node ui/scripts/demo-seed.mjs --base http://127.0.0.1:<port>
//
// It makes the first admin, so it runs only while the setup window is open. Every admin call goes through that admin's session,
// so the audit log names a person. The project is "Lumen", an imaginary e-reader app: four segments (three per user, one for the
// whole project), a deprecated and a retired preference, a pending revision, an options function, tokens and 24 users.
// All names and addresses are invented. The function code returns a fixed list, so the server needs no network.

const args = process.argv.slice(2);
const base = args[args.indexOf("--base") + 1];
if (!args.includes("--base") || base === undefined) {
  console.error("usage: demo-seed.mjs --base http://127.0.0.1:<port>  (PREFBASE_DEMO_USER and PREFBASE_DEMO_PASSWORD set)");
  process.exit(2);
}
const user = process.env.PREFBASE_DEMO_USER;
const password = process.env.PREFBASE_DEMO_PASSWORD;
if (!user || !password) {
  console.error("Set PREFBASE_DEMO_USER and PREFBASE_DEMO_PASSWORD: the seed makes this admin.");
  process.exit(2);
}

const origin = new URL(base).origin;
let cookie = "";

async function call(method, path, body, headers = {}) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: { Accept: "application/json", Origin: origin, ...(cookie !== "" ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return { data: text === "" ? null : JSON.parse(text), res };
}
const admin = (method, path, body) => call(method, `/api/admin${path}`, body).then((r) => r.data);
const enc = encodeURIComponent;
const DAY = 86_400_000;
const P = "/projects/lumen";
const pref = (segment, key) => `${P}/segments/${segment}/preferences/${key}`;

const setup = await fetch(new URL("/api/admin/setup", base));
if (setup.status !== 200 || (await setup.json()).open !== true) {
  console.error("The first-admin setup is closed, so this server is in use. The seed runs only on a fresh database.");
  process.exit(1);
}
const made = await call("POST", "/api/admin/setup", { username: user, password });
cookie = (made.res.headers.get("set-cookie") ?? "").split(";")[0];

// ---- The definition. One file, applied in one step. ----
const choice = (key, values, def, description) => ({ key, type: "string", default: def, constraints: { enum: values }, description });
const file = {
  project: "lumen",
  definition_version: 0,
  segments: [
    {
      key: "appearance",
      scope: "user",
      description: "How the reader looks. Each person has their own.",
      preferences: [
        choice("theme", ["system", "light", "dark"], "system", "Color scheme of the reader."),
        choice("accent", ["indigo", "teal", "amber", "rose"], "indigo", "Highlight color for links, buttons and the progress bar."),
        { key: "font_size", type: "int", default: 17, constraints: { min: 12, max: 32 }, description: "Text size in points." },
        choice("font_family", ["serif", "sans", "dyslexia-friendly"], "serif", "Typeface of the book text."),
        { key: "line_spacing", type: "double", default: 1.4, constraints: { min: 1, max: 2 }, description: "Space between lines, as a multiple of the text size." },
        { key: "reduce_motion", type: "bool", default: false, description: "Turn off page-turn animations." },
        { key: "compact_mode", type: "bool", default: false, description: "Pack more text on each page." },
      ],
    },
    {
      key: "reading",
      scope: "user",
      description: "How a person reads and what they aim for.",
      preferences: [
        { key: "daily_goal_minutes", type: "int", default: 20, constraints: { min: 5, max: 240 }, description: "Reading time that counts as a goal met." },
        { key: "keep_screen_on", type: "bool", default: true, description: "Stop the screen from sleeping while a book is open." },
        { key: "highlight_colors", type: "list", element: { type: "string" }, default: ["yellow", "green"], constraints: { enum: ["yellow", "green", "blue", "pink"], maxItems: 4 }, description: "Colors offered in the highlight menu." },
      ],
    },
    {
      key: "notifications",
      scope: "user",
      description: "What the app may send, and when.",
      preferences: [
        choice("digest", ["off", "daily", "weekly"], "weekly", "How often the reading digest arrives."),
        { key: "channels", type: "map", element: { type: "bool" }, default: { email: true, push: true, sms: false }, description: "Where notifications go." },
        {
          key: "quiet_hours",
          type: "list",
          element: { type: "object", fields: { day: { type: "string", required: true }, from: { type: "string", required: true }, to: { type: "string", required: true } } },
          default: [],
          constraints: { maxItems: 7 },
          description: "Times when nothing is sent.",
        },
      ],
    },
    {
      key: "features",
      scope: "project",
      description: "Settings for everyone, changed by the team without a release.",
      preferences: [
        { key: "maintenance_banner", type: "string", nullable: true, default: null, constraints: { maxLength: 200 }, description: "A notice shown at the top of the app. Empty means none." },
        { key: "max_upload_mb", type: "int", default: 25, constraints: { min: 1, max: 100 }, description: "Largest file a person may upload to their library." },
        { key: "new_onboarding", type: "bool", default: false, description: "Show the new first-run tour." },
        { key: "beta_programs", type: "list", element: { type: "string" }, default: [], description: "Programs that are open to testers." },
        { key: "rate_limits", type: "map", element: { type: "int" }, default: { api_per_minute: 600, search_per_minute: 120 }, description: "Requests a client may make in a minute." },
        { key: "legacy_reader", type: "bool", default: true, description: "Use the first version of the reader." },
      ],
    },
  ],
};
const plan = await admin("POST", `${P}/definition/plan`, { definition: file, createProject: true });
await admin("PUT", `${P}/definition`, { definition: file, createProject: true, plan_hash: plan.plan_hash });
await admin("PATCH", P, { name: "Lumen", description: "An e-reader for phones and tablets: the settings its apps read and each reader's own choices." });

// ---- An options function: the topics a reader may follow. Only a person's session may publish code. ----
const TOPICS_CODE = `// The topics a reader may follow. In production this calls the catalog service with ctx.fetch.
async function run(ctx) {
  const topics = ["Fiction", "Science", "History", "Biography", "Poetry", "Travel", "Design", "Philosophy"];
  return topics.map((name) => ({ value: name.toLowerCase(), label: name }));
}`;
const topicOptions = ["fiction", "science", "history", "biography", "poetry", "travel", "design", "philosophy"].map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }));
await admin("POST", `${P}/segments/notifications/preferences`, {
  key: "topics",
  definition: {
    type: "list",
    element: { type: "string" },
    default: [],
    description: "Topics the reader follows. The list on offer comes from the catalog service.",
    functions: { options: { source: TOPICS_CODE, ttlSeconds: 3600, fallback: topicOptions.slice(0, 4) } },
  },
});
await admin("POST", `${pref("notifications", "topics")}/publish`);
await admin("POST", `${pref("notifications", "topics")}/functions/options/refresh`);

// ---- The lifecycle: a deprecation with a sunset, a retirement, a pending revision, a draft. ----
await admin("POST", `${pref("appearance", "compact_mode")}/move`, { to: "deprecated", sunsetAt: Date.now() + 45 * DAY, replacedBy: { segment: "appearance", key: "line_spacing" } });
await admin("POST", `${pref("features", "legacy_reader")}/move`, { to: "deprecated" });
await admin("POST", `${pref("features", "legacy_reader")}/move`, { to: "retired" });
await admin("POST", `${pref("appearance", "accent")}/revision`, {
  patch: { constraints: { enum: ["indigo", "teal", "amber", "rose", "violet", "slate"] }, description: "Highlight color for links, buttons and the progress bar. Violet and slate are new." },
  note: "Two more accent colors from the design refresh",
});
await admin("POST", `${P}/segments/reading/preferences`, { key: "focus_mode", definition: { type: "bool", default: false, description: "Hide everything except the text. In design review." } });

// ---- Project values, set by the team. ----
await admin("PATCH", `${P}/segments/features/values`, {
  set: {
    maintenance_banner: "Scheduled maintenance on Sunday, 02:00 to 03:00 UTC. Reading offline keeps working.",
    max_upload_mb: 50,
    new_onboarding: true,
    beta_programs: ["audiobooks", "family-sharing"],
  },
});

// ---- Tokens: one for each app, a read-only one for analytics, and an admin token for CI. ----
const ios = await admin("POST", `${P}/tokens`, { name: "lumen-ios", scope: "rw" });
await admin("POST", `${P}/tokens`, { name: "lumen-android", scope: "rw" });
await admin("POST", `${P}/tokens`, { name: "lumen-web", scope: "rw" });
await admin("POST", `${P}/tokens`, { name: "analytics-export", scope: "ro" });
await admin("POST", "/admin-tokens", { name: "ci-definition-sync" });

// ---- Readers: the app reads each one on sign-in, and many change something. ----
const v1 = (method, path, body) => call(method, `/api/v1${path}`, body, { Authorization: `Bearer ${ios.token}`, Cookie: null, Origin: null }).then((r) => r.data);
const readers = [
  ["maya.chen@example.com", { theme: "dark", accent: "teal", font_size: 19, line_spacing: 1.6 }, { daily_goal_minutes: 45, highlight_colors: ["yellow", "pink"] }, { digest: "daily", topics: ["science", "design"] }],
  ["tom.okafor@example.com", { theme: "light", font_family: "sans", font_size: 16 }, { daily_goal_minutes: 30 }, { digest: "weekly", channels: { email: true, push: false, sms: false } }],
  ["priya.nair@example.com", { theme: "dark", accent: "rose", font_family: "dyslexia-friendly", font_size: 22, line_spacing: 1.8 }, { daily_goal_minutes: 60, keep_screen_on: false }, { topics: ["fiction", "poetry", "travel"] }],
  ["lucas.moreau@example.com", { theme: "system", reduce_motion: true }, { highlight_colors: ["blue"] }, { digest: "off" }],
  ["hannah.weber@example.com", { accent: "amber", font_size: 18 }, { daily_goal_minutes: 15 }, { quiet_hours: [{ day: "mon", from: "22:00", to: "07:00" }, { day: "sat", from: "23:00", to: "09:00" }] }],
  ["sam.rivera@example.com", { theme: "dark", font_size: 24 }, {}, { channels: { email: false, push: true, sms: false }, topics: ["history"] }],
  ["aiko.tanaka@example.com", { theme: "light", accent: "indigo", font_family: "serif", line_spacing: 1.5 }, { daily_goal_minutes: 90, highlight_colors: ["green", "blue", "pink"] }, { digest: "daily", topics: ["poetry", "philosophy"] }],
  ["noah.fischer@example.com", { font_size: 14, line_spacing: 1.2 }, { keep_screen_on: false }, {}],
  ["isla.mcleod@example.com", { theme: "dark", accent: "amber" }, { daily_goal_minutes: 25 }, { digest: "weekly", topics: ["biography", "history", "travel"] }],
  ["omar.haddad@example.com", { theme: "light", font_size: 20 }, { daily_goal_minutes: 40 }, { channels: { email: true, push: true, sms: true } }],
  ["elena.petrova@example.com", { theme: "dark", font_family: "sans", accent: "teal" }, {}, { digest: "daily" }],
  ["david.kim@example.com", { font_size: 17 }, { highlight_colors: ["yellow"] }, {}],
  ["zoe.bennett@example.com", { theme: "system", reduce_motion: true, font_size: 21 }, { daily_goal_minutes: 20 }, { topics: ["design"] }],
  ["mateo.silva@example.com", { theme: "dark" }, { daily_goal_minutes: 120 }, {}],
  ["fatima.rahman@example.com", { theme: "light", accent: "rose", line_spacing: 1.7 }, {}, { digest: "weekly", quiet_hours: [{ day: "fri", from: "21:00", to: "06:30" }] }],
  ["jack.sullivan@example.com", {}, {}, {}],
  ["amara.diallo@example.com", { font_size: 18, theme: "dark" }, { keep_screen_on: false }, { topics: ["fiction"] }],
  ["henrik.larsen@example.com", { theme: "light", font_family: "serif", font_size: 16 }, { daily_goal_minutes: 35 }, { digest: "off" }],
  ["chloe.dubois@example.com", { accent: "rose", theme: "dark" }, { highlight_colors: ["pink", "yellow"] }, { topics: ["poetry", "travel"] }],
  ["ravi.patel@example.com", { font_size: 26, line_spacing: 1.9 }, { daily_goal_minutes: 10 }, {}],
  ["sofia.rossi@example.com", {}, { daily_goal_minutes: 50 }, { digest: "daily" }],
  ["liam.oconnor@example.com", { theme: "dark", font_size: 18 }, {}, {}],
  ["mei.lin@example.com", { theme: "light", accent: "teal", reduce_motion: true }, { daily_goal_minutes: 30 }, { topics: ["science", "philosophy"] }],
  ["ben.carter@example.com", {}, {}, { channels: { email: true, push: false, sms: false } }],
];
for (const [id, appearance, reading, notifications] of readers) {
  const u = `${P}/users/${enc(id)}/segments`;
  await v1("GET", `${u}/appearance`);
  for (const [segment, set] of [["appearance", appearance], ["reading", reading], ["notifications", notifications]]) {
    if (Object.keys(set).length > 0) await v1("PATCH", `${u}/${segment}`, { set });
  }
}

console.log(`Seeded the Lumen project with ${readers.length} readers as ${user}.`);
