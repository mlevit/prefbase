// Builds both outputs: dist/esm (ES modules) and dist/cjs (CommonJS), each with its own declarations.
// The package says "type": "module", so dist/cjs gets a package.json that says "commonjs". Without it,
// Node would load the CommonJS files as ES modules.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

rmSync(join(root, "dist"), { recursive: true, force: true });
for (const [name, type] of [
  ["esm", "module"],
  ["cjs", "commonjs"],
]) {
  const run = spawnSync(process.execPath, [tsc, "-p", join(root, `tsconfig.${name}.json`)], { stdio: "inherit" });
  if (run.status !== 0) process.exit(run.status ?? 1);
  const out = join(root, "dist", name);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ type })}\n`);
}
console.log("Built dist/esm and dist/cjs.");
