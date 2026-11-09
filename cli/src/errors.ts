/** The exit codes. Scripts and agents rely on them, so they never change. */
export const EXIT = {
  /** The command did what it says. A dry run that ran is also done. */
  done: 0,
  /** Something failed: the network, a timeout, a 5xx answer, a file that cannot be read or written. */
  error: 1,
  /** The command line is wrong: an unknown command or flag, a missing argument, a bad value. Nothing was sent. */
  usage: 2,
  /** The server or the CLI refused the request, or the input breaks a rule. */
  refused: 3,
  /** The project, segment, preference, user, token or route does not exist. */
  notFound: 4,
  /** The thing to create exists already. */
  exists: 5,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** The error body of the server, and of the CLI's own refusals: `{ error, code, key?, expected?, hint }`. */
export interface ErrorBody {
  error: string;
  code: string;
  key?: string;
  expected?: string;
  hint: string;
  [extra: string]: unknown;
}

/** A failure that the CLI prints and turns into an exit code. */
export class CliError extends Error {
  readonly exit: ExitCode;
  readonly body: ErrorBody;
  /** The HTTP status, when the server answered. */
  readonly status: number | undefined;

  constructor(exit: ExitCode, body: ErrorBody, status?: number) {
    super(body.error);
    this.name = "CliError";
    this.exit = exit;
    this.body = body;
    this.status = status;
  }
}

/** A mistake on the command line. Nothing was sent. */
export function usage(error: string, hint: string): CliError {
  return new CliError(EXIT.usage, { error, code: "usage", hint });
}

/** A refusal by the CLI itself, before or instead of a request. */
export function refused(code: string, error: string, hint: string, extra: Record<string, unknown> = {}): CliError {
  return new CliError(EXIT.refused, { error, code, hint, ...extra });
}

// A rename to an existing key is "exists" too: the key is taken.
const EXISTS = new Set(["already_exists", "key_in_use"]);

/**
 * The exit code of a server error. The code decides first, then the status:
 * `already_exists` and `key_in_use` are 5, any 404 is 4, any other 4xx is 3, and anything else is 1.
 */
export function exitOf(status: number, code: string): ExitCode {
  if (EXISTS.has(code)) return EXIT.exists;
  if (status === 404) return EXIT.notFound;
  if (status >= 400 && status < 500) return EXIT.refused;
  return EXIT.error;
}
