import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// These tests run the BUILT package (`dist/`), the way an app uses it: `require("prefbase")` and `import "prefbase"`.
// The `test` script builds first. Each check runs in a child `node`, so Node's own resolver reads the exports map.
// Node 22.12 and later can `require()` an ES module, so a plain require would pass even if the exports map were
// wrong. The checks therefore compare the resolved file.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(fixture: string): {
  format: string;
  resolved: string;
  exports: string[];
  state: Record<string, unknown>;
  errorIsError: boolean;
} {
  const out = execFileSync(process.execPath, [join(root, "test", "fixtures", fixture)], { cwd: root, encoding: "utf8" });
  return JSON.parse(out) as ReturnType<typeof run>;
}

const API = ["PrefbaseError", "PrefbaseUnavailableError", "createPrefbase"];

describe("the built package", () => {
  it("loads with require() from the CommonJS build", () => {
    const result = run("entry.cjs");
    expect(result.resolved).toBe(join(root, "dist", "cjs", "index.js"));
    expect(result.exports).toEqual(API);
    expect(result.state).toMatchObject({ values: { a: 1 }, sources: { a: "user" }, revision: 7, stale: false });
    expect(result.errorIsError).toBe(true);
  });

  it("loads with import from the ES module build", () => {
    const result = run("entry.mjs");
    expect(result.resolved).toBe(pathToFileURL(join(root, "dist", "esm", "index.js")).href);
    expect(result.exports).toEqual(API);
    expect(result.state).toMatchObject({ values: { a: 1 }, sources: { a: "user" }, revision: 7, stale: false });
    expect(result.errorIsError).toBe(true);
  });

  it("marks each build with the module type Node needs", () => {
    expect(JSON.parse(readFileSync(join(root, "dist", "cjs", "package.json"), "utf8"))).toEqual({ type: "commonjs" });
    expect(JSON.parse(readFileSync(join(root, "dist", "esm", "package.json"), "utf8"))).toEqual({ type: "module" });
  });

  it("has every file the exports map names, declarations included", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      main: string;
      module: string;
      types: string;
      exports: Record<string, string | Record<string, string | Record<string, string>>>;
    };
    const files = new Set<string>([pkg.main, pkg.module, pkg.types]);
    const collect = (value: unknown): void => {
      if (typeof value === "string") files.add(value);
      else if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
    };
    collect(pkg.exports);
    for (const name of ["cjs/index.js", "cjs/index.d.ts", "esm/index.js", "esm/index.d.ts"]) {
      expect(files, name).toContain(`./dist/${name}`);
    }
    for (const file of files) expect(existsSync(join(root, file)), file).toBe(true);
  });

  it("depends on nothing at run time", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    // Marked private upstream, so nothing there can publish it. The public copy drops the mark (oss/generate.py): its release workflow
    // publishes it. The sync builds and tests that copy too, so both are right.
    expect([true, undefined]).toContain(pkg.private);
    // A release bumps the version, so the test checks its shape and not one number.
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
