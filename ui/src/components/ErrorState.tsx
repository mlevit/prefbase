import type { ApiError } from "../api.js";
import { s } from "../strings.js";
import { Button } from "./Button.js";
import { WarningIcon } from "./icons.js";

/** The server's error code and the key it is about, for an answer from the server (not a network failure or a 5xx). */
function CodeLine({ error }: { error: ApiError }) {
  if (error.status === 0 || error.status >= 500) return null;
  return <p className="font-mono text-xs leading-5 break-all">{s.errors.codeLine(error.code, error.key)}</p>;
}

/** An error in a form or a dialog: the server's message, what it expected, its hint and its code. */
export function ErrorText({ error }: { error: ApiError }) {
  return (
    <div className="flex gap-2 rounded-md border border-transparent bg-danger-soft px-3 py-2.5 text-sm leading-5 text-danger-soft-fg" role="alert">
      <WarningIcon />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="font-medium break-words">{error.message}</p>
        {error.expected !== undefined && error.expected !== "" && <p className="break-words">{s.errors.expected(error.expected)}</p>}
        {error.hint !== undefined && error.hint !== "" && <p className="break-words">{error.hint}</p>}
        <CodeLine error={error} />
      </div>
    </div>
  );
}

/** A whole section that did not load, with a way to try again. */
export function ErrorState({ error, onRetry, title = s.errors.loadFailed, retryLabel = s.common.retry }: { error: ApiError; onRetry?: () => void; title?: string; retryLabel?: string }) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-surface px-5 py-6" role="alert">
      <div className="flex items-center gap-2 text-danger-soft-fg">
        <WarningIcon />
        <h2 className="text-base font-semibold text-fg">{title}</h2>
      </div>
      <div className="flex flex-col gap-1 text-sm leading-6">
        <p className="break-words text-fg">{error.message}</p>
        {error.hint !== undefined && error.hint !== "" && <p className="break-words text-muted">{error.hint}</p>}
        <div className="text-muted">
          <CodeLine error={error} />
        </div>
      </div>
      {onRetry !== undefined && <Button onClick={onRetry}>{retryLabel}</Button>}
    </div>
  );
}
