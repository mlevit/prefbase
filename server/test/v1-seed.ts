import { createToken, revokeToken } from "../src/auth/store.js";
import type { Db } from "../src/db/types.js";
import { createPreference, createProject, createSegment, publishPreference, type PreferenceDefinition } from "../src/domain/index.js";
import { T0 } from "./http-helpers.js";

/** The tokens of the seed. The golden contract files name them as `{{TOKEN}}`, `{{RO_TOKEN}}` and so on. */
export interface SeedTokens {
  /** A `rw` token of `demo`. */
  TOKEN: string;
  /** A `ro` token of `demo`. */
  RO_TOKEN: string;
  /** A `rw` token of `other`. */
  OTHER_TOKEN: string;
  /** A `rw` token of `demo` that is revoked. */
  REVOKED_TOKEN: string;
  /** An admin token: it works on /api/admin only. */
  ADMIN_TOKEN: string;
}

const ctx = { actor: "admin:seed", now: () => T0 };

/**
 * The world of the /api/v1 tests and of the golden contract files (the upstream design notes, "Golden contract files"):
 * - Project `demo`:
 *   - Segment `prefs` (scope `user`): `theme` (string: light, dark or system; default light), `font_size` (int 8 to 40,
 *     default 14), `tags` (list of strings, at most 5, default []), `legacy_mode` (bool, default false), and the draft
 *     `beta` (bool).
 *   - Segment `site` (scope `project`): `motd` (nullable string of at most 200 characters, default null) and
 *     `maintenance` (bool, default false).
 * - Project `other`: segment `prefs` (scope `user`) with `theme`.
 * Its definition_version is 6.
 */
export async function seedDemo(db: Db): Promise<SeedTokens> {
  const defs: [string, string, string, PreferenceDefinition][] = [
    ["demo", "prefs", "theme", { type: "string", default: "light", constraints: { enum: ["light", "dark", "system"] }, description: "Colour scheme" }],
    ["demo", "prefs", "font_size", { type: "int", default: 14, constraints: { min: 8, max: 40 } }],
    ["demo", "prefs", "tags", { type: "list", element: { type: "string" }, default: [], constraints: { maxItems: 5 } }],
    ["demo", "prefs", "legacy_mode", { type: "bool", default: false }],
    ["demo", "site", "motd", { type: "string", nullable: true, default: null, constraints: { maxLength: 200 } }],
    ["demo", "site", "maintenance", { type: "bool", default: false }],
    ["other", "prefs", "theme", { type: "string", default: "dark" }],
  ];
  await createProject(db, { key: "demo", name: "Demo" }, ctx);
  await createSegment(db, { project: "demo", key: "prefs", scope: "user" }, ctx);
  await createSegment(db, { project: "demo", key: "site", scope: "project" }, ctx);
  await createProject(db, { key: "other", name: "Other" }, ctx);
  await createSegment(db, { project: "other", key: "prefs", scope: "user" }, ctx);
  for (const [project, segment, key, definition] of defs) {
    await createPreference(db, { project, segment, key, definition }, ctx);
    await publishPreference(db, { project, segment, key }, ctx);
  }
  await createPreference(db, { project: "demo", segment: "prefs", key: "beta", definition: { type: "bool", default: false } }, ctx);

  const make = (project: string | null, name: string, scope: "rw" | "ro") =>
    createToken(db, project === null ? { kind: "admin" } : { kind: "project", project }, { name, scope, actor: ctx.actor, at: T0 });
  const revoked = await make("demo", "old-app", "rw");
  await revokeToken(db, { kind: "project", project: "demo" }, revoked.id, { actor: ctx.actor, at: T0 });
  return {
    TOKEN: (await make("demo", "demo-app", "rw")).token,
    RO_TOKEN: (await make("demo", "demo-reader", "ro")).token,
    OTHER_TOKEN: (await make("other", "other-app", "rw")).token,
    REVOKED_TOKEN: revoked.token,
    ADMIN_TOKEN: (await make(null, "cli", "rw")).token,
  };
}
