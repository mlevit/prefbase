import { pino, type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "./config.js";

export type { Logger };

/**
 * Fields that hold a secret or a preference value. The logger writes "[redacted]" in their place.
 * Code must not log these at all: this list is the safety net, not the rule.
 */
const REDACT = [
  "token",
  "*.token",
  "authorization",
  "*.authorization",
  "*.headers.authorization",
  "*.headers.cookie",
  "password",
  "*.password",
  "value",
  "*.value",
  "values",
  "*.values",
  "url",
  "*.url",
];

/** A JSON logger: one object per line on stdout, or on `destination` in tests. */
export function createLogger(level: LogLevel, destination?: DestinationStream): Logger {
  const options = { level, base: null, redact: { paths: REDACT, censor: "[redacted]" } };
  return destination ? pino(options, destination) : pino(options);
}
