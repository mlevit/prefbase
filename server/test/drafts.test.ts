import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/index.js";
import type { Db } from "../src/db/types.js";
import { DRAFT_REFERENCES } from "../src/domain/index.js";
import { freshDb, listTables, TARGETS } from "./helpers.js";
import { expectError, harness, json, setUp, type Harness } from "./http-helpers.js";
import { seedDemo, type SeedTokens } from "./v1-seed.js";

const PREFS = "/api/admin/projects/demo/segments/prefs/preferences";
const BETA = `${PREFS}/beta`;
const SOURCE = "async function run() { return [true, false] }";
const withFunction = { functions: { options: { source: SOURCE, fallback: [true, false] } } };

type Row = Record<string, unknown>;

/** Every foreign key column that points at `preference`, as `table.column`, read from the schema itself. */
async function columnsPointingAtPreference(db: Db): Promise<string[]> {
  const out: string[] = [];
  if (db.dialect === "sqlite") {
    for (const table of await listTables(db)) {
      for (const fk of await db.query<{ parent: string; col: string }>('SELECT "table" AS parent, "from" AS col FROM pragma_foreign_key_list(?)', [table])) {
        if (fk.parent === "preference") out.push(`${table}.${fk.col}`);
      }
    }
  } else {
    const rows = await db.query<{ child: string; col: string }>(
      `SELECT kcu.table_name AS child, kcu.column_name AS col
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.constraint_schema = tc.constraint_schema
         JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.constraint_schema = tc.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema() AND ccu.table_name = 'preference'`,
    );
    out.push(...rows.map((r) => `${r.child}.${r.col}`));
  }
  return [...new Set(out)].sort();
}

/** Every row of every table but `audit`, without `updated_at` (a definition change takes row locks by an UPDATE of it). */
async function snapshot(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of await listTables(db)) {
    if (table === "audit") continue;
    out[table] = (await db.query<Row>(`SELECT * FROM ${table}`))
      .map((r) => {
        const rest = Object.fromEntries(Object.entries(r).filter(([k]) => k !== "updated_at"));
        return JSON.stringify(rest, Object.keys(rest).sort());
      })
      .sort();
  }
  return out;
}

for (const target of TARGETS) {
  describe.skipIf(!target.available)(`${target.dialect} draft edit and discard`, () => {
    const db = freshDb(target);
    let tokens: SeedTokens;
    beforeEach(async () => {
      await migrate(db());
      tokens = await seedDemo(db());
    });

    const definitionVersion = async () => (await db().query<{ v: number }>("SELECT definition_version AS v FROM project WHERE key = 'demo'"))[0]?.v;
    const betaId = async () =>
      (await db().query<{ id: string }>("SELECT p.id FROM preference p JOIN segment s ON s.id = p.segment_id JOIN project j ON j.id = s.project_id WHERE j.key = 'demo' AND s.key = 'prefs' AND p.key = 'beta'"))[0]?.id ?? "";
    const lastAudit = async () => (await db().query<{ action: string; actor: string; before_json: string | null; after_json: string | null }>("SELECT action, actor, before_json, after_json FROM audit ORDER BY id DESC LIMIT 1"))[0];
    const start = async (): Promise<{ h: Harness; cookie: string }> => {
      const h = harness(db(), {}, { tick: true });
      return { h, cookie: await setUp(h) };
    };

    it("lists every column that points at a preference, so a discard checks each one", async () => {
      // A new table with a foreign key to preference fails here until DRAFT_REFERENCES has it.
      expect(await columnsPointingAtPreference(db())).toEqual([...DRAFT_REFERENCES.map((r) => `${r.table}.${r.column}`), "preference_version.preference_id"].sort());
    });

    it("changes a draft's version 1 in place: no new version, no definition_version change, one audit row", async () => {
      const { h, cookie } = await start();
      const version = await definitionVersion();
      const before = await snapshot(db());
      const res = await h.call("PATCH", BETA, { cookie, body: { patch: { default: true, description: "Beta features" }, note: "first try" } });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({
        key: "beta",
        state: "draft",
        version: 1,
        definition: { type: "bool", nullable: false, default: true, description: "Beta features" },
        changes: [
          { field: "default", before: false, after: true },
          { field: "description", after: "Beta features" },
        ],
      });
      expect(await definitionVersion()).toBe(version);
      // Only the draft's version row changed.
      const after = await snapshot(db());
      for (const table of Object.keys(before)) if (table !== "preference_version") expect([table, after[table]]).toEqual([table, before[table]]);
      expect(await db().query("SELECT version, published_at, default_json, description, note FROM preference_version WHERE preference_id = ?", [await betaId()])).toEqual([
        { version: 1, published_at: null, default_json: "true", description: "Beta features", note: "first try" },
      ]);
      expect(after.preference_version?.filter((r) => !(before.preference_version ?? []).includes(r))).toHaveLength(1);
      const row = await lastAudit();
      expect(row?.action).toBe("preference.draft_update");
      expect(JSON.parse(row?.before_json ?? "null")).toEqual({ segment: "prefs", key: "beta", version: 1, definition: { type: "bool", nullable: false, default: false } });
      expect(JSON.parse(row?.after_json ?? "null")).toMatchObject({ segment: "prefs", key: "beta", version: 1, definition: { default: true, description: "Beta features" }, note: "first try" });

      // The publish puts the edited definition in service.
      expect((await h.call("POST", `${BETA}/publish`, { cookie })).status).toBe(200);
      const read = await json<{ values: Record<string, unknown> }>(await h.call("GET", "/api/v1/projects/demo/users/u1/segments/prefs", { token: tokens.TOKEN }));
      expect(read.values.beta).toBe(true);
      await expectError(await h.call("PATCH", BETA, { cookie, body: { patch: { default: false } } }), 409, "not_draft");
    });

    it("keeps function source out of the audit row: its hash only", async () => {
      const { h, cookie } = await start();
      expect((await h.call("PATCH", BETA, { cookie, body: { patch: withFunction } })).status).toBe(200);
      const row = await lastAudit();
      expect(row?.after_json).not.toContain("async function");
      expect(JSON.parse(row?.after_json ?? "null")).toMatchObject({ definition: { functions: { options: { sourceHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown, fallback: [{ value: true }, { value: false }] } } } });
    });

    it("refuses a bad patch with the validator's own code, and changes nothing", async () => {
      const { h, cookie } = await start();
      const before = await snapshot(db());
      const audit = (await db().query("SELECT id FROM audit")).length;
      const patch = (p: unknown) => h.call("PATCH", BETA, { cookie, body: { patch: p } });
      await expectError(await patch({ default: "yes" }), 422, "invalid_default");
      await expectError(await patch({ constraints: { min: 1 } }), 422, "invalid_definition");
      await expectError(await patch({ type: "function" }), 422, "function_not_available");
      await expectError(await patch({}), 422, "invalid_definition");
      expect(await expectError(await patch({ scope: "project" }), 422, "invalid_definition")).toMatchObject({ hint: expect.stringContaining("segment of the other scope") as unknown });
      await expectError(await patch({ default: false }), 400, "invalid_request");
      await expectError(await h.call("PATCH", BETA, { cookie, body: { patch: { default: true }, extra: 1 } }), 400, "invalid_request");
      await expectError(await h.call("PATCH", `${PREFS}/nope`, { cookie, body: { patch: { default: true } } }), 404, "preference_not_found");
      await expectError(await h.call("PATCH", `${PREFS}/theme`, { cookie, body: { patch: { default: "dark" } } }), 409, "not_draft");
      expect(await snapshot(db())).toEqual(before);
      expect((await db().query("SELECT id FROM audit")).length).toBe(audit);
    });

    it("needs a person or the functions scope when the draft holds function source", async () => {
      const { h, cookie } = await start();
      const token = { token: tokens.ADMIN_TOKEN };
      await expectError(await h.call("PATCH", BETA, { ...token, body: { patch: withFunction } }), 403, "function_needs_session");
      // Without function source a token may change a draft.
      expect((await h.call("PATCH", BETA, { ...token, body: { patch: { description: "Beta" } } })).status).toBe(200);
      expect((await h.call("PATCH", BETA, { cookie, body: { patch: withFunction } })).status).toBe(200);
      // The merged definition keeps the source, so the token's change of another field is refused too. Removing it is not.
      await expectError(await h.call("PATCH", BETA, { ...token, body: { patch: { description: "Beta 2" } } }), 403, "function_needs_session");
      expect((await h.call("PATCH", BETA, { ...token, body: { patch: { functions: null } } })).status).toBe(200);
      expect((await lastAudit())?.actor).toMatch(/^token:/);
    });

    it("discards a draft, all of it and nothing else, and the key can be created again", async () => {
      const { h, cookie } = await start();
      const id = await betaId();
      const version = await definitionVersion();
      const before = await snapshot(db());
      const res = await h.call("DELETE", BETA, { cookie, body: { confirm: "beta" } });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ segment: "prefs", key: "beta", type: "bool", versions: 1 });
      expect(await definitionVersion()).toBe(version);
      const after = await snapshot(db());
      for (const table of Object.keys(before)) {
        // Only the draft's own rows went: each row left was there before, and no row names the draft.
        const gone = (before[table] ?? []).filter((r) => !(after[table] ?? []).includes(r));
        expect([table, (after[table] ?? []).filter((r) => !(before[table] ?? []).includes(r))]).toEqual([table, []]);
        expect([table, gone.length]).toEqual([table, table === "preference" || table === "preference_version" ? 1 : 0]);
        expect([table, gone.every((r) => r.includes(id))]).toEqual([table, true]);
      }
      const row = await lastAudit();
      expect(row?.action).toBe("preference.discard");
      expect(JSON.parse(row?.before_json ?? "null")).toEqual({ segment: "prefs", key: "beta", state: "draft", type: "bool" });
      await expectError(await h.call("GET", BETA, { cookie }), 404, "preference_not_found");

      const made = await h.call("POST", PREFS, { cookie, body: { key: "beta", definition: { type: "string", default: "x" } } });
      expect(made.status).toBe(201);
      expect(await json(made)).toMatchObject({ key: "beta", state: "draft", version: 1 });
      expect(await betaId()).not.toBe(id);
      expect(await json(await h.call("GET", BETA, { cookie }))).toMatchObject({ state: "draft", definition: { type: "string", default: "x" } });
    });

    it("refuses a discard without the key in confirm, of a published preference, and of a draft that another row points at", async () => {
      const { h, cookie } = await start();
      const before = await snapshot(db());
      expect(await expectError(await h.call("DELETE", BETA, { cookie, body: { confirm: "Beta" } }), 409, "confirm_mismatch")).toMatchObject({ expected: "the preference key" });
      await expectError(await h.call("DELETE", BETA, { cookie, body: {} }), 409, "confirm_mismatch");
      await expectError(await h.call("DELETE", BETA, { cookie }), 415, "unsupported_media_type");
      await expectError(await h.call("DELETE", `${PREFS}/theme`, { cookie, body: { confirm: "theme" } }), 409, "not_draft");
      await expectError(await h.call("DELETE", `${PREFS}/nope`, { cookie, body: { confirm: "nope" } }), 404, "preference_not_found");
      expect(await snapshot(db())).toEqual(before);

      // A deprecation that names the draft as its replacement, and an old key of the draft: each stops the discard.
      expect((await h.call("POST", `${PREFS}/legacy_mode/move`, { cookie, body: { to: "deprecated", replacedBy: { segment: "prefs", key: "beta" } } })).status).toBe(200);
      expect((await h.call("POST", `${BETA}/rename`, { cookie, body: { newKey: "beta2" } })).status).toBe(200);
      const used = await expectError(await h.call("DELETE", `${PREFS}/beta2`, { cookie, body: { confirm: "beta2" } }), 409, "preference_in_use");
      expect(used.error).toBe("beta2: other rows point at the draft (old keys: 1, deprecated preferences replaced by it: 1), so it is not discarded");
      expect((await h.call("DELETE", `${PREFS}/beta2/aliases/beta`, { cookie })).status).toBe(204);
      expect((await h.call("POST", `${PREFS}/legacy_mode/move`, { cookie, body: { to: "public" } })).status).toBe(200);
      expect((await h.call("DELETE", `${PREFS}/beta2`, { cookie, body: { confirm: "beta2" } })).status).toBe(200);
    });
  });
}
