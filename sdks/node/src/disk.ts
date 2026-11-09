import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isObject, parseDefinitions, parseState, type RawState } from "./state.js";
import type { Definitions } from "./types.js";

/** What identifies one copy: the user is null for a project-scope segment. */
export interface CopyKey {
  project: string;
  user: string | null;
  segment: string;
}

const FORMAT = 1;

/**
 * The file of one copy. The name is a hash, because a user id is up to 256 arbitrary characters and could
 * hold `/` or `..`. The file repeats the key, and a read refuses a file for another key.
 */
export function copyPath(cacheDir: string, key: CopyKey): string {
  const id = createHash("sha256").update(JSON.stringify([key.project, key.user, key.segment])).digest("hex");
  return join(cacheDir, `${id}.json`);
}

/**
 * The file of the copy of a project's definitions, which keeps the last options. Its hash input is a list of two, and
 * a segment's is a list of three, so the two names never meet.
 */
export function definitionsPath(cacheDir: string, project: string): string {
  const id = createHash("sha256").update(JSON.stringify([project, "definitions"])).digest("hex");
  return join(cacheDir, `${id}.json`);
}

/**
 * Saves the last-known-good copy. The write is atomic: a temporary file in the same folder, then a rename. The file
 * has mode 0600 and the folder is created on demand with mode 0700. It rejects when the disk refuses.
 */
export async function writeCopy(cacheDir: string, key: CopyKey, state: RawState): Promise<void> {
  await writeAtomic(cacheDir, copyPath(cacheDir, key), JSON.stringify({ format: FORMAT, ...key, savedAt: Date.now(), state }));
}

/** Saves the last definitions the server sent, as `writeCopy` saves a segment. */
export async function writeDefinitionsCopy(cacheDir: string, project: string, definitions: Definitions): Promise<void> {
  await writeAtomic(cacheDir, definitionsPath(cacheDir, project), JSON.stringify({ format: FORMAT, kind: "definitions", project, savedAt: Date.now(), definitions }));
}

/** Reads the copy of the definitions. A missing, unreadable or corrupt file gives null. */
export async function readDefinitionsCopy(cacheDir: string, project: string): Promise<Definitions | null> {
  try {
    const record: unknown = JSON.parse(await readFile(definitionsPath(cacheDir, project), "utf8"));
    if (!isObject(record) || record.format !== FORMAT || record.kind !== "definitions" || record.project !== project) return null;
    return parseDefinitions(record.definitions);
  } catch {
    return null;
  }
}

async function writeAtomic(cacheDir: string, file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Reads a copy. A missing, unreadable or corrupt file gives null. */
export async function readCopy(cacheDir: string, key: CopyKey): Promise<RawState | null> {
  try {
    return parseCopy(await readFile(copyPath(cacheDir, key), "utf8"), key);
  } catch {
    return null;
  }
}

/** The same as `readCopy`, without waiting. */
export function readCopySync(cacheDir: string, key: CopyKey): RawState | null {
  try {
    return parseCopy(readFileSync(copyPath(cacheDir, key), "utf8"), key);
  } catch {
    return null;
  }
}

function parseCopy(text: string, key: CopyKey): RawState | null {
  const record: unknown = JSON.parse(text);
  if (!isObject(record) || record.format !== FORMAT) return null;
  if (record.project !== key.project || record.user !== key.user || record.segment !== key.segment) return null;
  return parseState(record.state);
}
