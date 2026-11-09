import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { PrefbaseError, type ErrorCode } from "../domain/errors.js";

/** The JSON body of every 4xx answer. A 5xx answer is always `{ error: "internal error", code: "internal" }`. */
export const ErrorBody = z.object({
  error: z.string().describe("What went wrong. It never repeats a value, a token or a password."),
  code: z.string().describe("A machine-readable code. The upstream design notes lists each one."),
  key: z.string().optional(),
  expected: z.string().optional(),
  hint: z.string().describe("One line that says what to do."),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

export const INTERNAL_ERROR = { error: "internal error", code: "internal" } as const;

export function apiError(code: ErrorCode, status: number, message: string, hint: string): PrefbaseError {
  return new PrefbaseError({ code, status, message, hint });
}

export function notFound(): PrefbaseError {
  return apiError("not_found", 404, "not found", "check the method and the path: GET /openapi.json lists every route");
}

export function errorBody(err: PrefbaseError): ErrorBody {
  const body: ErrorBody = { error: err.message, code: err.code, hint: err.hint };
  if (err.key !== undefined) body.key = err.key;
  if (err.expected !== undefined) body.expected = err.expected;
  return body;
}

export function sendError(c: Context, err: PrefbaseError, headers?: Record<string, string>): Response {
  return c.json(errorBody(err), err.status as ContentfulStatusCode, headers);
}
