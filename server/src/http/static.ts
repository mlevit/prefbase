import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Hono } from "hono";
import { getMimeType } from "hono/utils/mime";
import type { Logger } from "../logger.js";
import type { AppEnv } from "./routes.js";

/** The UI's page: no inline script or style, no framing. Base UI's inline style tags are switched off in the app. */
export const UI_CSP = "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

/** Vite puts the hashed bundle files under /assets/. Their names change with their content. */
const IMMUTABLE = "public, max-age=31536000, immutable";

interface UiFile {
  body: Uint8Array<ArrayBuffer>;
  type: string;
}

/**
 * Serves the built admin UI from `dir` (`PREFBASE_UI_DIR`): its files, and index.html for every other GET outside
 * /api/, so a deep link such as /projects/web/tokens works. The files are read once, when the app is made: a rebuilt
 * UI needs a restart. A missing directory logs one warning, and UI paths answer 404. The API works either way.
 * Add this after every API route: Hono runs matching handlers in the order they were added, so a route answers first.
 */
export function addUi(app: Hono<AppEnv>, { dir, logger }: { dir: string; logger: Logger }): void {
  const files = readUi(dir);
  if (files === null) {
    logger.warn({ dir }, "the admin UI is not built or PREFBASE_UI_DIR is wrong: UI paths answer 404");
    return;
  }
  const index = files.get("/index.html");

  // Middleware, not a route: it is no API route, so the OpenAPI document does not list it.
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if ((c.req.method !== "GET" && c.req.method !== "HEAD") || path === "/api" || path.startsWith("/api/")) return next();
    const file = files.get(path);
    // An unknown file under /assets/ is a stale bundle name: answer 404, not the page.
    const page = file === undefined && !path.startsWith("/assets/") ? index : undefined;
    const found = file ?? page;
    if (found === undefined) return next();
    const headers: Record<string, string> = {
      "Content-Type": found.type,
      "Content-Security-Policy": UI_CSP,
      "X-Frame-Options": "DENY",
      "Cache-Control": file !== undefined && path.startsWith("/assets/") ? IMMUTABLE : "no-cache",
    };
    return c.body(found.body, 200, headers);
  });
}

/** Every file under `dir`, by its URL path. Null when `dir` has no index.html. */
function readUi(dir: string): Map<string, UiFile> | null {
  try {
    if (!statSync(join(dir, "index.html")).isFile()) return null;
  } catch {
    return null;
  }
  const files = new Map<string, UiFile>();
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const full = join(dir, name);
    if (!statSync(full).isFile()) continue;
    const path = `/${relative(dir, full).split(sep).join("/")}`;
    const type = getMimeType(path) ?? "application/octet-stream";
    files.set(path, { body: new Uint8Array(readFileSync(full)), type: type.startsWith("text/") && !type.includes("charset") ? `${type}; charset=utf-8` : type });
  }
  return files;
}
