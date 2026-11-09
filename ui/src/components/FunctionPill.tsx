import type { PreferenceDefinition } from "../api.js";
import { holdsFunction } from "../definition.js";
import { s } from "../strings.js";
import { Badge } from "./Badge.js";

/** The pill after a preference's type when its allowed values or its default come from a function. Nothing otherwise. */
export function FunctionPill({ def }: { def: PreferenceDefinition | undefined | null }) {
  if (!holdsFunction(def)) return null;
  const options = def?.functions?.options !== undefined;
  const dflt = def?.functions?.default !== undefined;
  const title = options && dflt ? s.functions.pillTitle.both : options ? s.functions.pillTitle.options : s.functions.pillTitle.default;
  return (
    <Badge tone="accent" title={title}>
      {s.functions.pill}
    </Badge>
  );
}
