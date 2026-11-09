import { useState, type FormEvent } from "react";
import { admin, useGet, type UserPage } from "../api.js";
import { Button, buttonClass } from "../components/Button.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorState } from "../components/ErrorState.js";
import { Field, Input } from "../components/Field.js";
import { ChevronRightIcon, SearchIcon } from "../components/icons.js";
import { Key } from "../components/Key.js";
import { Pager } from "../components/Pager.js";
import { Skeleton } from "../components/Spinner.js";
import { Row, Table } from "../components/Table.js";
import { Time } from "../components/Time.js";
import { Link, projectPath, userPath } from "../router.js";
import { s } from "../strings.js";

const LIMIT = 50;
const COLUMNS = "lg:grid-cols-[minmax(0,1fr)_10rem_10rem_1rem]";

/** The users an app has registered, by id prefix. A row opens the user's values. */
export function UsersTab({ projectKey }: { projectKey: string }) {
  const [draft, setDraft] = useState("");
  const [prefix, setPrefix] = useState("");
  const [offset, setOffset] = useState(0);
  const page = useGet<UserPage>(admin.usersPath(projectKey, { prefix, offset, limit: LIMIT }));

  const search = (e: FormEvent) => {
    e.preventDefault();
    setPrefix(draft);
    setOffset(0);
  };

  return (
    <>
      <p className="text-sm leading-6 text-muted">{s.users.intro}</p>
      <form role="search" onSubmit={search} className="sm:max-w-xl">
        <Field label={s.users.search} help={s.users.searchHelp}>
          <div className="flex gap-2">
            <Input className="flex-1 font-mono" type="search" autoCapitalize="none" autoComplete="off" spellCheck={false} value={draft} onChange={(e) => setDraft(e.target.value)} />
            <Button type="submit">
              <SearchIcon />
              {s.users.searchButton}
            </Button>
            {prefix !== "" && (
              <Button
                variant="ghost"
                onClick={() => {
                  setDraft("");
                  setPrefix("");
                  setOffset(0);
                }}
              >
                {s.users.clear}
              </Button>
            )}
          </div>
        </Field>
      </form>
      {page.error !== undefined ? (
        <ErrorState error={page.error} onRetry={page.reload} />
      ) : page.data === undefined ? (
        <Skeleton rows={4} />
      ) : page.data.users.length === 0 && offset === 0 ? (
        prefix === "" ? (
          <EmptyState
            title={s.users.emptyTitle}
            body={s.users.emptyBody}
            action={
              <Link to={projectPath(projectKey, "tokens")} className={buttonClass("secondary")}>
                {s.users.emptyAction}
              </Link>
            }
          />
        ) : (
          <EmptyState title={s.users.noMatchTitle} body={s.users.noMatchBody} />
        )
      ) : (
        <div className={`flex flex-col gap-3 ${page.loading ? "opacity-60" : ""}`} aria-busy={page.loading}>
          <Table label={s.project.tabs.users} columns={COLUMNS} headers={[s.users.userId, s.users.firstSeen, s.users.lastSeen]}>
            {page.data.users.map((u) => (
              <Row
                key={u.userId}
                columns={COLUMNS}
                primary={
                  <Link
                    to={userPath(projectKey, u.userId)}
                    aria-label={s.users.open(u.userId)}
                    className="rounded-sm font-mono text-sm wrap-anywhere after:absolute after:inset-0 hover:underline hover:underline-offset-2"
                  >
                    <Key>{u.userId}</Key>
                  </Link>
                }
                cells={[
                  { label: s.users.firstSeen, value: <Time at={u.firstSeenAt} /> },
                  { label: s.users.lastSeen, value: <Time at={u.lastSeenAt} /> },
                ]}
                actions={
                  <span className="text-muted" aria-hidden="true">
                    <ChevronRightIcon />
                  </span>
                }
              />
            ))}
          </Table>
          <Pager offset={offset} count={page.data.users.length} next={page.data.next} limit={LIMIT} onChange={setOffset} />
        </div>
      )}
    </>
  );
}
