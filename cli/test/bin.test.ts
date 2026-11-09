import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMANDS, commandHelp } from "../src/run.js";
import { cli, json, printed, scratch, spawnCli, type Scratch } from "./harness.js";

describe("the built prefbase command", () => {
  let s: Scratch;
  beforeAll(async () => {
    s = await scratch();
  });
  afterAll(async () => {
    await s.stop();
    for (const text of printed) expect(text).not.toContain(s.token);
  });

  it("runs as a process with the fixed exit codes", async () => {
    const env = { PREFBASE_URL: s.url, PREFBASE_ADMIN_TOKEN: s.token };
    const help = await spawnCli(["--help"], {});
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Exit codes: 0 done, 1 error, 2 usage, 3 refused or invalid, 4 not found, 5 exists.");

    const made = await spawnCli(["projects", "create", "bin", "--json"], env);
    expect(made.code).toBe(0);
    expect(json(made)).toMatchObject({ key: "bin", name: "bin" });
    expect((await spawnCli(["projects", "create", "bin", "--json"], env)).code).toBe(5);
    expect((await spawnCli(["prefs", "list", "missing", "--json"], env)).code).toBe(4);
    expect((await spawnCli(["projects", "create", "Bad"], env)).code).toBe(3);
    expect((await spawnCli(["projects", "frobnicate"], env)).code).toBe(2);
    expect((await spawnCli(["projects", "list"], { PREFBASE_URL: "http://127.0.0.1:9", PREFBASE_ADMIN_TOKEN: s.token })).code).toBe(1);

    // A token in argv is refused, and the refusal does not repeat it.
    const leaked = await spawnCli(["projects", "list", "--token", s.token], { PREFBASE_URL: s.url });
    expect(leaked.code).toBe(2);
    expect(leaked.stderr).toContain("shows in ps");
  });

  it("has a help text for every command, and every group", async () => {
    for (const c of COMMANDS) {
      const text = commandHelp(c);
      expect(text).toMatch(/^Usage: prefbase /);
      expect(text).toContain("-h, --help");
      expect(text.includes("--dry-run")).toBe(c.write === true);
      const r = await cli(s, [...c.name.split(" "), "--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(`${text}\n`);
      // Plain text for agents too: no semicolons in the help, and no colour.
      expect(text).not.toContain(";");
      expect(text).not.toContain("\u001b[");
    }
    const group = await cli(s, ["tokens", "--help"]);
    expect(group.stdout).toContain("tokens create");
    expect(group.stdout).not.toContain("projects list");
    expect((await cli(s, ["tokens"])).code).toBe(2);
  });
});
