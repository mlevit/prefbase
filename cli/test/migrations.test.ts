import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, DIALECTS, expectFailure, json, printed, scratch, seedUsers, type CliResult, type Scratch } from "./harness.js";

interface Plan {
  dryRun: boolean;
  key: string;
  fromVersion: number;
  toVersion: number;
  converter: Record<string, unknown>;
  counts: Record<string, number>;
  samples: { before: string; after: string; outcome: string }[];
  planHash: string;
  runId?: string;
}
interface Run {
  id: string;
  kind: string;
  state: string;
  undoUntil: number | null;
}

const PREFS = "/segments/prefs/preferences";

for (const { dialect, available } of DIALECTS) {
  describe.skipIf(!available)(`${dialect}: migrate, migrations, migration undo and replace`, () => {
    let s: Scratch;
    beforeAll(async () => {
      s = await scratch(dialect);
    });
    afterAll(async () => {
      await s.stop();
      for (const text of printed) expect(text).not.toContain(s.token);
    });

    const ok = (r: CliResult) => expect(r.code, `${r.stdout}${r.stderr}`).toBe(0);

    /** A project with a user segment `prefs`, the published preferences, and one registered user per entry of `users`. */
    async function project(key: string, prefs: { key: string; type: string; default: string; constraints?: string }[], users: Record<string, Record<string, unknown>>): Promise<void> {
      ok(await cli(s, ["projects", "create", key]));
      ok(await cli(s, ["segments", "create", key, "prefs", "--scope", "user"]));
      for (const p of prefs) {
        ok(await cli(s, ["prefs", "create", key, "prefs", p.key, "--type", p.type, "--default", p.default, ...(p.constraints !== undefined ? ["--constraints", p.constraints] : [])]));
        ok(await cli(s, ["publish", key, "prefs", p.key]));
      }
      await seedUsers(s, key, "prefs", users);
    }

    /** What an app reads for one key of one user. */
    async function valueOf(project: string, user: string, key: string): Promise<unknown> {
      const r = await cli(s, ["values", "get", project, "prefs", "--user", user, "--json"]);
      ok(r);
      return json<{ values: Record<string, unknown> }>(r).values[key];
    }

    it("migrates stored values in place: a dry run, a wrong hash, the run, the run list, and the undo", async () => {
      await project("mig", [{ key: "font_size", type: "int", default: "14", constraints: '{"min":8,"max":40}' }], { u1: { font_size: 20 }, u2: { font_size: 30 }, u3: { font_size: 12 } });
      const at = ["mig", "prefs", "font_size"];
      const base = `/api/admin/projects/mig${PREFS}/font_size`;
      const edit = await cli(s, ["prefs", "edit", ...at, "--type", "string", "--default", '"14"', "--constraints", '{"maxLength":4}']);
      ok(edit);
      expect(edit.stdout).toContain("class migrating");
      expect(edit.stdout).toContain("converters that fit: format, map, default");
      expect(edit.stdout).toContain(`Migrate the stored values: prefbase migrate mig prefs font_size --converter '{"kind":"format"}'.`);

      // Without a converter the server asks for one, and names the kinds that fit.
      expect(expectFailure(await cli(s, ["migrate", ...at, "--json"]), 3, "invalid_converter").hint).toContain("format, map, default");

      // The dry run is the server's own answer, and it changes nothing.
      const converter = { kind: "format" };
      const dry = await cli(s, ["migrate", ...at, "--converter", JSON.stringify(converter), "--json"]);
      ok(dry);
      const plan = json<Plan>(dry);
      expect(plan).toMatchObject({
        dryRun: true,
        key: "font_size",
        fromVersion: 1,
        toVersion: 2,
        converter: { kind: "format", onFail: "default" },
        counts: { total: 3, converted: 3, unchanged: 0, defaulted: 0, dropped: 0, failed: 0 },
      });
      expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(plan.samples).toHaveLength(3);
      expect(plan).toEqual(await (await s.raw("POST", `${base}/revision/migrate`, { converter })).json());
      expect(await valueOf("mig", "u1", "font_size")).toBe(20);

      const human = await cli(s, ["migrate", ...at, "--converter", JSON.stringify(converter)]);
      ok(human);
      expect(human.stdout).toContain("Migration of prefs/font_size from version 1 to 2. Dry run: nothing changed.");
      expect(human.stdout).toContain("3 stored values: 3 converted, 0 unchanged, 0 defaulted, 0 dropped, 0 failed");
      expect(human.stdout).toContain(`plan_hash: ${plan.planHash}`);
      expect(human.stdout).toContain(`To migrate, run: prefbase migrate mig prefs font_size --converter '{"kind":"format","onFail":"default"}' --confirm ${plan.planHash}`);

      // --dry-run with --confirm is still a dry run. A wrong hash is the server's plan_changed.
      const both = await cli(s, ["migrate", ...at, "--converter", JSON.stringify(converter), "--confirm", plan.planHash, "--dry-run", "--json"]);
      expect(json<Plan>(both).dryRun).toBe(true);
      expectFailure(await cli(s, ["migrate", ...at, "--converter", JSON.stringify(converter), "--confirm", "0".repeat(64), "--json"]), 3, "plan_changed");
      expect(await valueOf("mig", "u1", "font_size")).toBe(20);

      // A converter from a file has the same hash, and the real run needs it.
      const file = join(s.dir, "converter.json");
      await writeFile(file, JSON.stringify(converter));
      expect(json<Plan>(await cli(s, ["migrate", ...at, "--converter", `@${file}`, "--json"])).planHash).toBe(plan.planHash);
      const real = await cli(s, ["migrate", ...at, "--converter", `@${file}`, "--confirm", plan.planHash, "--json"]);
      expect(real.code, real.stdout).toBe(0);
      expect(json<Plan>(real)).toMatchObject({ dryRun: false, fromVersion: 1, toVersion: 2, counts: { converted: 3 } });
      expect(json<Plan>(real).runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await valueOf("mig", "u1", "font_size")).toBe("20");
      expect(json(await cli(s, ["prefs", "show", ...at, "--json"]))).toMatchObject({ version: 2, definition: { type: "string" } });

      // The run list is the server's own answer.
      const listed = await cli(s, ["migrations", ...at, "--json"]);
      expect(json(listed)).toEqual(await (await s.raw("GET", `${base}/migrations`)).json());
      const [run] = json<{ migrations: Run[] }>(listed).migrations;
      expect(run).toMatchObject({ kind: "in_place", state: "done", fromVersion: 1, toVersion: 2, counts: { converted: 3, defaulted: 0, dropped: 0, failed: 0 } });
      expect(run?.undoUntil).toBeGreaterThan(Date.now());
      expect((await cli(s, ["migrations", ...at])).stdout).toMatch(/in_place\s+done\s+1 -> 2\s+3\s+0\s+0\s+0/);

      // The undo: a write after the migration stays, and the undo counts it as kept.
      ok(await cli(s, ["values", "set", "mig", "prefs", "--user", "u1", 'font_size="25"']));
      const undoDry = await cli(s, ["migration", "undo", ...at, "--json"]);
      ok(undoDry);
      const undo = json<{ dryRun: boolean; runId: string; planHash: string }>(undoDry);
      expect(undo).toMatchObject({ dryRun: true, runId: run?.id, fromVersion: 2, toVersion: 3, restoresVersion: 1, counts: { restored: 2, kept: 1 } });
      expect(undo).toEqual(await (await s.raw("POST", `${base}/migration/undo`, {})).json());
      const undoHuman = await cli(s, ["migration", "undo", ...at]);
      expect(undoHuman.stdout).toContain("Undo of the migration of prefs/font_size. Dry run: nothing changed.");
      expect(undoHuman.stdout).toContain(`To undo it, run: prefbase migration undo mig prefs font_size --confirm ${undo.planHash}`);
      expectFailure(await cli(s, ["migration", "undo", ...at, "--confirm", "0".repeat(64), "--json"]), 3, "plan_changed");
      expect(json<{ dryRun: boolean }>(await cli(s, ["migration", "undo", ...at, "--confirm", undo.planHash, "--dry-run", "--json"])).dryRun).toBe(true);
      expect(await valueOf("mig", "u2", "font_size")).toBe("30");

      const undone = await cli(s, ["migration", "undo", ...at, "--confirm", undo.planHash, "--json"]);
      expect(undone.code, undone.stdout).toBe(0);
      expect(json(undone)).toMatchObject({ dryRun: false, counts: { restored: 2, kept: 1 } });
      expect(await valueOf("mig", "u2", "font_size")).toBe(30);
      expect(json(await cli(s, ["prefs", "show", ...at, "--json"]))).toMatchObject({ version: 3, definition: { type: "int" } });
      // The latest run is undone, so there is none left to undo.
      expectFailure(await cli(s, ["migration", "undo", ...at, "--json"]), 4, "migration_not_found");
      expect(json<{ migrations: Run[] }>(await cli(s, ["migrations", ...at, "--json"])).migrations[0]?.state).toBe("undone");
    });

    it("counts the values that cannot convert, refuses an aborting run, and refuses a change that needs no migration", async () => {
      await project(
        "abort",
        [
          { key: "size", type: "string", default: '"14"' },
          { key: "theme", type: "string", default: '"light"' },
        ],
        { u1: { size: "12" }, u2: { size: "abc" }, u3: { size: "7" } },
      );
      const at = ["abort", "prefs", "size"];
      expectFailure(await cli(s, ["migrate", ...at, "--converter", '{"kind":"default"}', "--json"]), 4, "no_pending_revision");
      ok(await cli(s, ["prefs", "edit", ...at, "--type", "int", "--default", "14"]));

      const abort = '{"kind":"parse","onFail":"abort"}';
      const plan = json<Plan>(await cli(s, ["migrate", ...at, "--converter", abort, "--json"]));
      expect(plan.counts).toMatchObject({ total: 3, converted: 2, failed: 1 });
      // The dry run exits 0, says what the real run will do, and prints no command to run it.
      const human = await cli(s, ["migrate", ...at, "--converter", abort]);
      ok(human);
      expect(human.stdout).toContain("1 stored value cannot be converted");
      expect(human.stdout).not.toContain("To migrate, run");
      expectFailure(await cli(s, ["migrate", ...at, "--converter", abort, "--confirm", plan.planHash, "--json"]), 3, "convert_failed");
      expect(await valueOf("abort", "u1", "size")).toBe("12");

      // With onFail default, the value that cannot convert goes back to the default.
      const lenient = json<Plan>(await cli(s, ["migrate", ...at, "--converter", '{"kind":"parse"}', "--json"]));
      expect(lenient.counts).toMatchObject({ converted: 2, defaulted: 1, failed: 0 });
      ok(await cli(s, ["migrate", ...at, "--converter", '{"kind":"parse"}', "--confirm", lenient.planHash]));
      expect(await valueOf("abort", "u1", "size")).toBe(12);
      expect(await valueOf("abort", "u2", "size")).toBe(14);

      // A safe change needs no migration.
      ok(await cli(s, ["prefs", "edit", "abort", "prefs", "theme", "--description", "Colour theme"]));
      expectFailure(await cli(s, ["migrate", "abort", "prefs", "theme", "--converter", '{"kind":"default"}', "--json"]), 3, "invalid_request");

      // Mistakes on the command line send nothing.
      expectFailure(await cli(s, ["migrate", ...at, "--converter", "not json", "--json"]), 2, "usage");
      expectFailure(await cli(s, ["migrate", ...at, "--converter", "[1]", "--json"]), 2, "usage");
      expectFailure(await cli(s, ["migrate", ...at, "--converter", "@/nonexistent/converter.json", "--json"]), 1, "file_unreadable");
      expectFailure(await cli(s, ["migrate", "abort", "--json"]), 2, "usage");
      expectFailure(await cli(s, ["replace", ...at, "--sunset", "2099-01-01T00:00:00Z", "--json"]), 2, "usage");
      expectFailure(await cli(s, ["replace", ...at, "--by", "theme", "--json"]), 2, "usage");
      expectFailure(await cli(s, ["replace", ...at, "--by", "a/b/c", "--sunset", "2099-01-01T00:00:00Z", "--json"]), 2, "usage");
    });

    it("replaces a preference by another one: a dry run, the hash, the run and the forward sync", async () => {
      await project(
        "rep",
        [
          { key: "font_size", type: "int", default: "14", constraints: '{"min":8,"max":40}' },
          { key: "text_size", type: "int", default: "14", constraints: '{"min":8,"max":60}' },
        ],
        { u1: { font_size: 20 }, u2: { font_size: 30 }, u3: { font_size: 12, text_size: 40 } },
      );
      const at = ["rep", "prefs", "font_size"];
      const base = `/api/admin/projects/rep${PREFS}/font_size`;
      const sunset = new Date(Date.now() + 90 * 86_400_000).toISOString();
      const sunsetAt = Date.parse(sunset);

      const dry = await cli(s, ["replace", ...at, "--by", "text_size", "--sunset", sunset, "--json"]);
      ok(dry);
      const plan = json<Plan & { from: unknown; to: unknown }>(dry);
      expect(plan).toMatchObject({
        dryRun: true,
        from: { segment: "prefs", key: "font_size" },
        to: { segment: "prefs", key: "text_size" },
        converter: { kind: "default", onFail: "drop" },
        sunsetAt,
        counts: { total: 3, skipped: 1 },
      });
      expect(plan).toEqual(await (await s.raw("POST", `${base}/replace`, { by: { segment: "prefs", key: "text_size" }, sunsetAt })).json());

      // The new preference may be named with its segment. The command to run it repeats everything the hash covers.
      const human = await cli(s, ["replace", ...at, "--by", "prefs/text_size", "--sunset", sunset]);
      ok(human);
      expect(human.stdout).toContain("Replace prefs/font_size by prefs/text_size. Dry run: nothing changed.");
      expect(human.stdout).toContain(
        `To replace it, run: prefbase replace rep prefs font_size --by prefs/text_size --sunset ${sunsetAt} --converter '{"kind":"default","onFail":"drop"}' --confirm ${plan.planHash}`,
      );

      // The hash covers the sunset. The server refuses a past sunset, the preference itself and an unknown preference.
      expectFailure(await cli(s, ["replace", ...at, "--by", "text_size", "--sunset", sunset, "--confirm", "0".repeat(64), "--json"]), 3, "plan_changed");
      const later = new Date(sunsetAt + 86_400_000).toISOString();
      expectFailure(await cli(s, ["replace", ...at, "--by", "text_size", "--sunset", later, "--confirm", plan.planHash, "--json"]), 3, "plan_changed");
      expectFailure(await cli(s, ["replace", ...at, "--by", "text_size", "--sunset", "2020-01-01T00:00:00Z", "--json"]), 3, "invalid_request");
      expectFailure(await cli(s, ["replace", ...at, "--by", "font_size", "--sunset", sunset, "--json"]), 3, "invalid_request");
      expectFailure(await cli(s, ["replace", ...at, "--by", "nope", "--sunset", sunset, "--json"]), 4, "preference_not_found");
      expect(json(await cli(s, ["prefs", "show", ...at, "--json"]))).toMatchObject({ state: "public" });

      const real = await cli(s, ["replace", ...at, "--by", "text_size", "--sunset", sunset, "--confirm", plan.planHash, "--json"]);
      expect(real.code, real.stdout).toBe(0);
      expect(json<Plan>(real)).toMatchObject({ dryRun: false, counts: { total: 3, skipped: 1 } });
      expect(json(await cli(s, ["prefs", "show", ...at, "--json"]))).toMatchObject({
        state: "deprecated",
        deprecated: { sunset: sunsetAt, replacedBy: { segment: "prefs", key: "text_size" } },
      });
      // The seed copied the values of the users that had none, and left u3's own value.
      expect(await valueOf("rep", "u1", "text_size")).toBe(20);
      expect(await valueOf("rep", "u3", "text_size")).toBe(40);
      // A write of the old key goes forward to the new one.
      ok(await cli(s, ["values", "set", "rep", "prefs", "--user", "u1", "font_size=22"]));
      expect(await valueOf("rep", "u1", "text_size")).toBe(22);

      const [run] = json<{ migrations: Run[] }>(await cli(s, ["migrations", ...at, "--json"])).migrations;
      expect(run).toMatchObject({ kind: "replace", state: "done", replacedBy: { segment: "prefs", key: "text_size" } });
      // A replace has no undo.
      expectFailure(await cli(s, ["migration", "undo", ...at, "--json"]), 4, "migration_not_found");
    });
  });
}
