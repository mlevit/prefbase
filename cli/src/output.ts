import type { CliError } from "./errors.js";

/** Where the CLI reads and writes. `main.ts` passes the process's own, and the tests pass their own. */
export interface Io {
  env: Record<string, string | undefined>;
  stdin: AsyncIterable<string | Buffer>;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** The `fetch` for HTTP. Default: the global one. */
  fetch?: typeof fetch;
}

/**
 * Everything the CLI prints goes through here. With `--json`, stdout holds exactly one JSON document: the server's
 * answer, or an error body. Notes for people go to stderr. Each text has every secret replaced by `[token]`.
 * The CLI prints no colour, so a pipe, a log or `NO_COLOR` never gets escape codes.
 */
export class Output {
  private readonly secrets: string[] = [];

  constructor(
    private readonly io: Io,
    readonly json: boolean,
  ) {}

  /** Adds a text that must never be printed, such as the admin token. */
  secret(value: string): void {
    if (value !== "") this.secrets.push(value);
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("[token]");
    return out;
  }

  /** The answer of a command: `value` as JSON with `--json`, else the lines that `human` makes. */
  result(value: unknown, human: () => string | string[]): void {
    if (this.json) {
      this.stdout(`${JSON.stringify(value ?? { ok: true }, null, 2)}\n`);
      return;
    }
    const lines = human();
    const text = Array.isArray(lines) ? lines.join("\n") : lines;
    if (text !== "") this.stdout(`${text}\n`);
  }

  /** Text as it is, on stdout: an exported file, a new token. */
  raw(text: string): void {
    this.stdout(text);
  }

  /** A note for a person, on stderr. It never changes what stdout holds. */
  note(text: string): void {
    this.io.stderr.write(this.redact(`${text}\n`));
  }

  /** A failure: its error body as JSON on stdout with `--json`, else readable lines on stderr. */
  error(err: CliError): void {
    if (this.json) {
      this.stdout(`${JSON.stringify(err.body, null, 2)}\n`);
      return;
    }
    const b = err.body;
    const lines = [`prefbase: ${b.error}`, `  code: ${b.code}${err.status !== undefined ? ` (HTTP ${err.status})` : ""}`];
    if (b.key !== undefined) lines.push(`  key: ${b.key}`);
    if (b.expected !== undefined) lines.push(`  expected: ${b.expected}`);
    if (b.hint !== "") lines.push(`  hint: ${b.hint}`);
    if (typeof b.next === "string") lines.push(`  next: ${b.next}`);
    if (Array.isArray(b.blocked)) {
      for (const item of b.blocked as Record<string, unknown>[]) {
        const where = [item.segment, item.key].filter((x) => typeof x === "string").join("/");
        lines.push(`  blocked ${where || "(file)"}: ${String(item.code)}: ${String(item.error)}`);
        if (typeof item.hint === "string" && item.hint !== "") lines.push(`    hint: ${item.hint}`);
      }
    }
    this.io.stderr.write(this.redact(`${lines.join("\n")}\n`));
  }

  private stdout(text: string): void {
    this.io.stdout.write(this.redact(text));
  }
}

/** Rows as columns padded to the widest cell. The last column is not padded. */
export function table(head: string[], rows: string[][]): string[] {
  const all = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  ").trimEnd());
}

/** A time in milliseconds as ISO 8601 in UTC, or `-` for none. */
export function time(ms: unknown): string {
  return typeof ms === "number" ? new Date(ms).toISOString() : "-";
}

/** A JSON value on one line. */
export function compact(value: unknown): string {
  return value === undefined ? "-" : JSON.stringify(value);
}
