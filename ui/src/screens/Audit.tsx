import { buttonClass } from "../components/Button.js";
import { Breadcrumb, PageHeader } from "../components/Layout.js";
import { Link } from "../router.js";
import { s } from "../strings.js";
import { AuditLog } from "./AuditTab.js";

/**
 * The whole audit log: every project's rows, and the rows with no project (setup, sign-ins, admin tokens and the rows
 * of deleted projects). The filters live in the address, so a filtered page can be shared.
 */
export function AuditScreen() {
  return (
    <>
      <title>{`${s.auditLog.title} · ${s.app.name}`}</title>
      <PageHeader title={s.auditLog.title} intro={s.auditLog.intro} eyebrow={<Breadcrumb trail={[{ label: s.project.breadcrumb, to: "/" }]} />} />
      <AuditLog
        label={s.auditLog.title}
        emptyTitle={s.auditLog.emptyTitle}
        emptyBody={s.auditLog.emptyBody}
        emptyAction={
          <Link to="/admin-tokens" className={buttonClass("secondary")}>
            {s.auditLog.emptyAction}
          </Link>
        }
      />
    </>
  );
}
