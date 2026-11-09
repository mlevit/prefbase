import { z } from "zod";
import type { Db } from "../db/types.js";
import { adminSetValues, getAppUser, resolveSegment, type FunctionRef, type ResolvedSegment } from "../domain/index.js";
import { identity } from "./admin.js";
import { param, type AppContext, type Routes } from "./routes.js";
import { segmentBody, SegmentValues } from "./v1.js";

export interface AdminValuesDeps {
  db: Db;
  now: () => number;
  /** Runs options functions now, for a write that would refuse a new value as not on offer (`WriteInput.refreshOptions`). */
  refreshOptions?: (refs: readonly FunctionRef[]) => Promise<void>;
}

// ---- Schemas ----

const Millis = z.number().int().describe("Milliseconds since the epoch");
const UserValues = SegmentValues.extend({
  registered: z.boolean().describe("False when no app has read this user's values: the values are then the defaults, and a write answers 404"),
  firstSeenAt: Millis.nullable().describe("When an app first read this user's values. Null when the user is not registered"),
  lastSeenAt: Millis.nullable().describe("When an app last read this user's values. Null when the user is not registered"),
});
const ValuesWrite = z.strictObject({
  set: z.record(z.string(), z.unknown()).optional().describe("Each key to set, with its new value"),
  unset: z.array(z.string()).optional().describe("Each key whose stored value to remove, so the default comes back: a reset"),
  ifRevision: z.number().int().min(0).optional().describe("The revision of the last read. The write answers 412 when the segment has moved on"),
});

// ---- Routes ----

const P = "/api/admin/projects/:project";

/**
 * Adds the admin's value routes: read and write the values of a project-scope segment, or of one user's user-scope
 * segment. A read never registers a user and never records a read: usage counts token reads only. A write never
 * creates a user, and writes an audit row (`adminSetValues`). Apps write values through `/api/v1`, never here.
 */
export function addAdminValueRoutes(routes: Routes, { db, now, refreshOptions }: AdminValuesDeps): void {
  const shapes = [
    { path: `${P}/segments/:segment/values`, perUser: false, whose: "the project's values of a project-scope segment" },
    { path: `${P}/users/:user/segments/:segment/values`, perUser: true, whose: "one user's values of a user-scope segment" },
  ];
  for (const { path, perUser, whose } of shapes) {
    const address = (c: AppContext) => ({ project: param(c, "project"), segment: param(c, "segment"), ...(perUser ? { userId: param(c, "user") } : {}) });
    /** The answer: the `/api/v1` body, and for a user whether they are registered and when an app saw them. */
    const answer = async (c: AppContext, resolved: ResolvedSegment) => {
      const body = segmentBody(resolved);
      if (!perUser) return c.json(body);
      const user = await getAppUser(db, param(c, "project"), param(c, "user"));
      return c.json({ ...body, registered: user !== null, firstSeenAt: user?.firstSeenAt ?? null, lastSeenAt: user?.lastSeenAt ?? null });
    };

    routes.add(
      {
        method: "get",
        path,
        summary: `Read ${whose}, with their sources. Never registers a user and never records a read.${perUser ? " An unknown user gets the defaults and registered: false." : ""}`,
        auth: "admin",
        status: 200,
        response: perUser ? UserValues : SegmentValues,
        errors: [400, 404, 422],
      },
      async (c) => answer(c, await resolveSegment(db, { ...address(c), register: false, now })),
    );
    routes.add(
      {
        method: "patch",
        path,
        summary: `Set and unset ${whose} in one write. unset resets a key to its default. Writes an audit row.${perUser ? " An unknown user answers 404 user_not_found: a write never creates a user." : ""}`,
        auth: "admin",
        body: ValuesWrite,
        status: 200,
        response: perUser ? UserValues : SegmentValues,
        errors: [404, 409, 410, 412, 422],
      },
      async (c, { body }) => {
        const input = {
          ...address(c),
          ...(body.set !== undefined ? { set: body.set } : {}),
          ...(body.unset !== undefined ? { unset: body.unset } : {}),
          ...(body.ifRevision !== undefined ? { ifMatch: body.ifRevision } : {}),
          ...(refreshOptions !== undefined ? { refreshOptions } : {}),
        };
        return answer(c, await adminSetValues(db, input, { actor: identity(c).actor, now }));
      },
    );
  }
}
