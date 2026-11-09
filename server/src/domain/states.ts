import { PrefbaseError } from "./errors.js";
import type { PreferenceState } from "./types.js";

export type MoveVerb = "publish" | "deprecate" | "retire" | "restore";

/** The allowed moves of a preference: from each state, where it can go and the verb for it. Every other move is refused. */
export const MOVES: Readonly<Record<PreferenceState, readonly { to: PreferenceState; verb: MoveVerb }[]>> = {
  draft: [{ to: "public", verb: "publish" }],
  public: [{ to: "deprecated", verb: "deprecate" }],
  deprecated: [
    { to: "retired", verb: "retire" },
    { to: "public", verb: "restore" },
  ],
  retired: [{ to: "deprecated", verb: "restore" }],
};

/** The allowed moves from a state, for `expected`: "from deprecated: retire (to retired) or restore (to public)". */
export function allowedMoves(from: PreferenceState): string {
  return `from ${from}: ${MOVES[from].map((m) => `${m.verb} (to ${m.to})`).join(" or ")}`;
}

/** The error for a move the table does not allow. `what` names the refused move, such as "move to draft". */
export function invalidTransition(key: string, from: PreferenceState, what: string): PrefbaseError {
  return new PrefbaseError({
    code: "invalid_transition",
    status: 409,
    message: `${key}: a ${from} preference cannot ${what}`,
    hint: "use one of the allowed moves: list the definitions with drafts to see the state",
    key,
    expected: allowedMoves(from),
  });
}
