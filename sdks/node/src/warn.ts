import type { Logger } from "./types.js";

const seen = new Set<string>();

/** Logs a warning once per `id` in this process. A logger that throws never breaks a read. */
export function warnOnce(logger: Logger, id: string, message: string): void {
  if (seen.has(id)) return;
  seen.add(id);
  warn(logger, message);
}

/** Logs a warning every time. A logger that throws never breaks a read. */
export function warn(logger: Logger, message: string): void {
  try {
    logger.warn(message);
  } catch {
    // A broken logger is not a reason to fail a read.
  }
}

/** Forgets every id, so a test can see a warning again. The package does not export it. */
export function resetWarnings(): void {
  seen.clear();
}
