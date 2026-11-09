import { useId, useState } from "react";
import { admin, toApiError, useGet, type ApiError, type PurgePlan, type UsageReport } from "../api.js";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ErrorState, ErrorText } from "../components/ErrorState.js";
import { PlainSelect } from "../components/Field.js";
import { Skeleton } from "../components/Spinner.js";
import { useToast } from "../components/Toast.js";
import { Time } from "../components/Time.js";
import { Link, preferencePath } from "../router.js";
import { s } from "../strings.js";

const QUIET_DAYS = [7, 30, 90, 180];

/**
 * The project's cleanup: deprecated preferences that nobody reads any more, and the purge of retired values (a dry
 * run first, then a confirm that sends the dry run's plan hash).
 */
export function Cleanup({ projectKey, onChanged }: { projectKey: string; onChanged: () => void }) {
  return (
    <Card title={s.cleanup.title}>
      <ReadyToRetire projectKey={projectKey} />
      <Purge projectKey={projectKey} onChanged={onChanged} />
    </Card>
  );
}

function ReadyToRetire({ projectKey }: { projectKey: string }) {
  const [quietDays, setQuietDays] = useState(30);
  const usage = useGet<UsageReport>(admin.usagePath(projectKey, quietDays));
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1">
          <h3 id={id} className="text-sm font-semibold">
            {s.cleanup.readyTitle}
          </h3>
          <p className="text-sm leading-6 text-muted">{s.cleanup.readyIntro}</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="shrink-0">{s.cleanup.quietFor}</span>
          <PlainSelect boxClassName="w-32" value={quietDays} onChange={(e) => setQuietDays(Number(e.target.value))}>
            {QUIET_DAYS.map((n) => (
              <option key={n} value={n}>
                {s.cleanup.days(n)}
              </option>
            ))}
          </PlainSelect>
        </label>
      </div>
      {usage.error !== undefined ? (
        <ErrorState error={usage.error} onRetry={usage.reload} />
      ) : usage.data === undefined ? (
        <Skeleton rows={1} />
      ) : usage.data.readyToRetire.length === 0 ? (
        <p className="rounded-md border border-dashed border-border-strong px-3 py-3 text-sm leading-6 text-muted">{s.cleanup.readyEmpty}</p>
      ) : (
        // No overflow-hidden: it would cut the links' touch targets at the list's edges.
        <ul className="divide-y divide-border rounded-md border border-border">
          {usage.data.readyToRetire.map((p) => (
            <li key={`${p.segment}/${p.key}`} className="flex flex-col gap-0.5 px-3 py-2 text-sm">
              <Link
                to={preferencePath(projectKey, p.segment, p.key)}
                className="touch-target self-start font-mono font-medium break-all text-accent-soft-fg underline-offset-2 hover:underline"
              >
                {`${p.segment}/${p.key}`}
              </Link>
              <span className="text-xs text-muted">
                {p.deprecatedAt !== null && (
                  <>
                    <Time at={p.deprecatedAt} text={s.cleanup.deprecatedSince} />
                    {" · "}
                  </>
                )}
                {p.lastReadAt !== null ? <Time at={p.lastReadAt} text={s.cleanup.lastRead} /> : s.cleanup.neverRead}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Purge({ projectKey, onChanged }: { projectKey: string; onChanged: () => void }) {
  const toast = useToast();
  const id = useId();
  const [plan, setPlan] = useState<PurgePlan | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | undefined>(undefined);

  const preview = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setPlan(await admin.purgeRetired(projectKey));
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby={id} className="flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex flex-col gap-1">
        <h3 id={id} className="text-sm font-semibold">
          {s.cleanup.purgeTitle}
        </h3>
        <p className="text-sm leading-6 text-muted">{s.cleanup.purgeIntro}</p>
      </div>
      {error !== undefined && <ErrorText error={error} />}
      {plan !== undefined &&
        (plan.total === 0 ? (
          <p className="text-sm leading-6" role="status">
            {s.cleanup.previewEmpty}
          </p>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-md border border-border" role="status">
            {plan.preferences.map((p) => (
              <li key={`${p.segment}/${p.key}`} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="font-mono break-all">{`${p.segment}/${p.key}`}</span>
                <span className="shrink-0 text-muted">{s.cleanup.values(p.values)}</span>
              </li>
            ))}
          </ul>
        ))}
      <div className="flex flex-wrap gap-2">
        <Button busy={busy} onClick={() => void preview()}>
          {s.cleanup.preview}
        </Button>
        {plan !== undefined && plan.total > 0 && (
          <ConfirmDialog
            trigger={<Button variant="danger">{s.cleanup.purge(plan.total)}</Button>}
            title={s.cleanup.purgeConfirmTitle}
            body={s.cleanup.purgeConfirmBody(plan.total)}
            confirmLabel={s.cleanup.purge(plan.total)}
            tone="danger"
            onConfirm={async () => {
              const done = await admin.purgeRetired(projectKey, plan.planHash);
              setPlan(undefined);
              toast(s.cleanup.purged(done.total));
              onChanged();
            }}
          />
        )}
      </div>
    </section>
  );
}
