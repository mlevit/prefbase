import { useState } from "react";
import { s } from "../strings.js";
import { Button } from "./Button.js";
import { CheckIcon, CopyIcon } from "./icons.js";

/**
 * Copies `text` to the clipboard. The clipboard API needs a secure page (https or localhost). When it is refused, the
 * button says so, and the text stays on screen to copy by hand.
 */
export function CopyButton({ text, label = s.common.copy, variant = "secondary" }: { text: string; label?: string; variant?: "secondary" | "primary" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Button variant={variant} onClick={() => void copy()}>
        {state === "copied" ? <CheckIcon /> : <CopyIcon />}
        {state === "copied" ? s.common.copied : label}
      </Button>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? s.common.copied : ""}
      </span>
      {state === "failed" && (
        <p className="text-xs leading-5 text-danger-soft-fg" role="alert">
          {s.common.copyFailed}
        </p>
      )}
    </div>
  );
}
