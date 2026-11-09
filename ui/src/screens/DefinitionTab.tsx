import { admin, useGet, type DefinitionFile } from "../api.js";
import { Button } from "../components/Button.js";
import { CopyButton } from "../components/CopyButton.js";
import { ErrorState } from "../components/ErrorState.js";
import { Skeleton } from "../components/Spinner.js";
import { s } from "../strings.js";
import { ImportSheet } from "./ImportSheet.js";

/** Saves `text` as a file through a temporary link. */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * The definition file of the project, as export writes it: the JSON, Copy, Download, and Import (plan, then apply).
 * A retired project has no Import.
 */
export function DefinitionTab({ projectKey, readOnly, onChanged }: { projectKey: string; readOnly: boolean; onChanged: () => void }) {
  const file = useGet<DefinitionFile>(admin.exportPath(projectKey));
  if (file.error !== undefined) return <ErrorState error={file.error} onRetry={file.reload} />;
  if (file.data === undefined) return <Skeleton rows={2} />;

  const json = `${JSON.stringify(file.data, null, 2)}\n`;
  return (
    <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex max-w-prose min-w-0 flex-1 flex-col gap-1">
          <p className="text-sm leading-6 text-muted">{s.definition.intro}</p>
          <p className="text-sm font-medium">{s.definition.version(file.data.definition_version)}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-start gap-2">
          <CopyButton text={json} label={s.definition.copy} />
          <Button onClick={() => download(`${projectKey}.prefbase.json`, json)}>{s.definition.download}</Button>
          {!readOnly && (
            <ImportSheet
              projectKey={projectKey}
              trigger={<Button variant="primary">{s.definition.import}</Button>}
              onApplied={() => {
                file.reload();
                onChanged();
              }}
            />
          )}
        </div>
      </div>
      <pre
        tabIndex={0}
        role="region"
        data-scroll
        aria-label={s.definition.label}
        className="max-h-[70dvh] overflow-auto rounded-lg border border-border bg-surface-2 p-4 font-mono text-xs leading-5 text-fg sm:text-sm"
      >
        <code>{json}</code>
      </pre>
    </>
  );
}
