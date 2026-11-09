import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import { PrefbaseError } from "../domain/errors.js";
import { apiError } from "./errors.js";

/** Who called an admin route, and how they proved it. */
export type AdminIdentity =
  | { method: "session"; name: string; actor: string; sessionId: string }
  | { method: "proxy"; name: string; actor: string }
  /** `functions`: the token has the functions scope, so it may stage, test and publish function source. */
  | { method: "token"; name: string; actor: string; tokenId: string; functions: boolean };

/** Who called an /api/v1 route: a live project token of the project in the path. */
export interface ProjectCaller {
  tokenId: string;
  name: string;
  scope: "rw" | "ro";
  project: string;
}

export interface AppEnv {
  Variables: { admin: AdminIdentity | undefined; caller: ProjectCaller | undefined };
}
export type AppContext = Context<AppEnv>;

type Out<S> = S extends z.ZodType ? z.output<S> : undefined;

export interface RouteSpec<B extends z.ZodType | undefined = undefined, Q extends z.ZodObject | undefined = undefined> {
  method: "get" | "post" | "put" | "patch" | "delete";
  /** Hono style: `/api/admin/projects/:project`. */
  path: string;
  summary: string;
  /**
   * `open`: anyone. `admin`: a session, a trusted-proxy admin or an admin token. `project`: a project token of the
   * project in the path (`/api/v1`). A project route skips the origin check: only a bearer token gets in.
   */
  auth: "open" | "admin" | "project";
  body?: B;
  query?: Q;
  /** The status of a success. */
  status: 200 | 201 | 204;
  response?: z.ZodType;
  /** The success has an `ETag`. A GET answers 304 with no body when `If-None-Match` matches it. */
  etag?: boolean;
  /** Request headers the route reads, for the OpenAPI document. */
  headers?: { name: string; description: string }[];
  /** Error statuses this route answers, besides those that every route of its kind answers. */
  errors?: number[];
}

export interface Guards {
  /** Sets the `admin` variable, or throws 401 or 403. */
  admin: MiddlewareHandler<AppEnv>;
  /** Sets the `caller` variable from a project token, or throws 401 or 403. */
  project: MiddlewareHandler<AppEnv>;
  /** Refuses a cross-origin state change. */
  origin: MiddlewareHandler<AppEnv>;
}

const ERROR_TEXT: Record<number, string> = {
  400: "The request is malformed",
  401: "No valid credential",
  403: "The credential may not do this, or the request is cross-origin",
  404: "Not found",
  409: "Conflicts with the current state",
  410: "Gone",
  412: "Precondition failed",
  413: "The body is larger than 1 MB",
  415: "The body is not JSON",
  422: "The input breaks a rule",
  429: "Too many attempts: wait for Retry-After seconds",
};

/**
 * The route table. Each route is added here once: this attaches its guards, parses and checks its body and query
 * with its zod schemas, and keeps the spec for the OpenAPI document. Auth is attached per route, never by a
 * path wildcard, so a route cannot miss it through a router quirk.
 */
export class Routes {
  readonly specs: RouteSpec<z.ZodType | undefined, z.ZodObject | undefined>[] = [];

  constructor(
    private readonly app: Hono<AppEnv>,
    private readonly guards: Guards,
  ) {}

  add<B extends z.ZodType | undefined = undefined, Q extends z.ZodObject | undefined = undefined>(
    spec: RouteSpec<B, Q>,
    handler: (c: AppContext, input: { body: Out<B>; query: Out<Q> }) => Response | Promise<Response>,
  ): void {
    this.specs.push(spec);
    const chain: MiddlewareHandler<AppEnv>[] = [];
    if (spec.auth === "admin") chain.push(this.guards.admin);
    if (spec.auth === "project") chain.push(this.guards.project);
    // A browser never adds a bearer token by itself, so a project route needs no origin check.
    else if (spec.method !== "get") chain.push(this.guards.origin);
    chain.push(async (c) => {
      const type = c.req.header("content-type");
      if (spec.method !== "get" && type !== undefined && !isJson(type)) {
        throw apiError("unsupported_media_type", 415, "the body must be JSON", "send Content-Type: application/json, or no body");
      }
      const body = spec.body === undefined ? undefined : await readJson(c, spec.body, type);
      const query = spec.query === undefined ? undefined : check(spec.query, c.req.query(), "query");
      return handler(c, { body: body as Out<B>, query: query as Out<Q> });
    });
    this.app.on(spec.method.toUpperCase(), spec.path, ...(chain as [MiddlewareHandler<AppEnv>]));
  }

  /** The OpenAPI 3.1 document, built from the specs and their zod schemas. */
  document(): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const spec of this.specs) {
      const parameters: Record<string, unknown>[] = [...spec.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({
        name: m[1],
        in: "path",
        required: true,
        schema: { type: "string" },
      }));
      if (spec.query !== undefined) {
        const q = jsonSchema(spec.query, "input") as { properties?: Record<string, unknown>; required?: string[] };
        for (const [name, schema] of Object.entries(q.properties ?? {})) {
          parameters.push({ name, in: "query", required: q.required?.includes(name) ?? false, schema });
        }
      }
      const headers = [...(spec.headers ?? [])];
      if (spec.etag === true && spec.method === "get") {
        headers.push({ name: "If-None-Match", description: "An ETag from an earlier answer. The answer is 304 with no body while it still matches." });
      }
      for (const h of headers) parameters.push({ name: h.name, in: "header", required: false, description: h.description, schema: { type: "string" } });

      const success: Record<string, unknown> = { description: "Done" };
      if (spec.response !== undefined) success.content = { "application/json": { schema: jsonSchema(spec.response, "output") } };
      if (spec.etag === true) success.headers = { ETag: { description: "A hash of the answer's content", schema: { type: "string" } } };
      const responses: Record<string, unknown> = { [spec.status]: success };
      const errors = new Set(spec.errors ?? []);
      if (spec.auth !== "open") [401, 403].forEach((s) => errors.add(s));
      if (spec.method !== "get") [403, 415].forEach((s) => errors.add(s));
      if (spec.body !== undefined) [400, 413].forEach((s) => errors.add(s));
      if (spec.query !== undefined) errors.add(400);
      if (spec.etag === true && spec.method === "get") responses[304] = { description: "Not modified: If-None-Match matches the current ETag. No body." };
      for (const s of [...errors].sort()) {
        responses[s] = { description: ERROR_TEXT[s] ?? "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
      }

      const security = { open: [], admin: [{ session: [] }, { proxy: [] }, { adminToken: [] }], project: [{ projectToken: [] }] }[spec.auth];
      const operation: Record<string, unknown> = { summary: spec.summary, security, responses };
      if (parameters.length > 0) operation.parameters = parameters;
      if (spec.body !== undefined) {
        operation.requestBody = { required: true, content: { "application/json": { schema: jsonSchema(spec.body, "input") } } };
      }
      (paths[toOpenApiPath(spec.path)] ??= {})[spec.method] = operation;
    }
    return {
      openapi: "3.1.0",
      info: { title: "Prefbase", version: "0.0.0", description: "Preferences service. Errors carry { error, code, key?, expected?, hint }." },
      paths,
      components: {
        schemas: {
          Error: {
            type: "object",
            required: ["error", "code", "hint"],
            properties: { error: { type: "string" }, code: { type: "string" }, key: { type: "string" }, expected: { type: "string" }, hint: { type: "string" } },
          },
        },
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: "prefbase_session", description: "Set by POST /api/admin/setup or /api/admin/login." },
          adminToken: { type: "http", scheme: "bearer", description: "An admin token (pba_...). A project token (pbp_...) is refused here." },
          projectToken: {
            type: "http",
            scheme: "bearer",
            description: "A project token (pbp_...), for /api/v1 only. Identity headers and cookies count for nothing there.",
          },
          proxy: {
            type: "apiKey",
            in: "header",
            name: "X-Prefbase-Proxy-Secret",
            description: "Trusted-proxy mode: the proxy secret plus the configured user header.",
          },
        },
      },
    };
  }
}

/** A path parameter, decoded. The route's path names it, so the router always sets it. */
export function param(c: AppContext, name: string): string {
  return c.req.param(name) ?? "";
}

/** `/a/:b` as OpenAPI writes it: `/a/{b}`. */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const out = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

function isJson(contentType: string): boolean {
  return contentType.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function readJson(c: AppContext, schema: z.ZodType, contentType: string | undefined): Promise<unknown> {
  if (contentType === undefined) {
    throw apiError("unsupported_media_type", 415, "the body must be JSON", "send Content-Type: application/json with a JSON body");
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw apiError("invalid_request", 400, "the body is not valid JSON", "send a JSON object");
  }
  return check(schema, raw, "body");
}

/** Parses `raw` with `schema`. The error names where the problem is and never repeats the input. */
function check(schema: z.ZodType, raw: unknown, where: string): unknown {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const at = issue && issue.path.length > 0 ? `${where}.${issue.path.join(".")}` : where;
  throw new PrefbaseError({
    code: "invalid_request",
    status: 400,
    message: `${at}: ${issue?.message ?? "invalid"}`,
    hint: "GET /openapi.json describes each request",
  });
}
