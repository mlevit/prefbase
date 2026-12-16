import { useMemo, useRef, type ReactNode } from "react";
import { trimSource } from "../definition.js";
import { tokenize, tokenLines, type Token, type TokenKind } from "../highlight.js";
import { Field, Textarea } from "./Field.js";

/** The number of lines of a text: one more than its line breaks. */
function lineCount(text: string): number {
  let n = 1;
  for (const ch of text) if (ch === "\n") n++;
  return n;
}

/** The colour of each kind of token: the `--code-*` tokens in styles.css. Plain text keeps the box's colour. */
const COLOUR: Record<TokenKind, string | undefined> = {
  keyword: "text-code-keyword",
  string: "text-code-string",
  comment: "text-code-comment",
  number: "text-code-number",
  function: "text-code-function",
  punctuation: "text-code-punctuation",
  plain: undefined,
};

function Tokens({ tokens }: { tokens: Token[] }) {
  return tokens.map((t, i) => (
    <span key={i} className={COLOUR[t.kind]}>
      {t.text}
    </span>
  ));
}

/**
 * A code box: a monospace text area with line numbers beside it, so a line in an error message is easy to find. Lines
 * do not wrap, so each number stays beside its line, and a long line scrolls sideways inside the box. The numbers
 * follow the text area's scroll. Tab moves the focus on, as in any form field. When the box loses focus, its text loses
 * the blank lines at its ends (`trimSource`), as the server stores it.
 *
 * The highlighting is a coloured copy of the code under the text area, whose own text is transparent. So the caret,
 * the selection, typing, undo and the phone's keyboard stay the browser's own, and the label wiring stays a text area's.
 * The copy uses the text area's font, size, padding and line height (`CONTROL` and `Textarea` in Field.tsx), so each
 * character sits under its own. A change to those classes must reach the copy too.
 */
export function CodeEditor({
  label,
  help,
  error,
  value,
  onChange,
  rows = 16,
}: {
  label: string;
  help?: ReactNode;
  error?: string | undefined;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
}) {
  const gutter = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLElement>(null);
  const tokens = useMemo(() => tokenize(value), [value]);
  const numbers = Array.from({ length: lineCount(value) }, (_, i) => i + 1);
  return (
    <Field label={label} help={help} error={error}>
      {/* The frame draws the border, so the numbers sit inside it. No overflow clip here: it would cut the focus ring. The frame holds the height cap, so the numbers and the text area stop together: a cap on the text area alone left the numbers and the coloured copy running past its scrollbar. */}
      <div className="flex max-h-[45svh] min-w-0 rounded-md border border-input bg-surface font-mono outline-accent has-[[aria-invalid=true]]:border-danger has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2">
        <div ref={gutter} aria-hidden="true" data-gutter className="shrink-0 overflow-hidden rounded-l-md border-r border-border bg-surface-2 px-2 py-2 text-right text-xs leading-6 text-muted">
          {numbers.map((n) => (
            <div key={n}>{n}</div>
          ))}
        </div>
        {/* The text area keeps the line height (24 px) and the top padding of the numbers, so they line up. */}
        <div className="relative flex min-w-0 flex-1">
          {/* A pre with no scroll of its own: the text area's scroll moves the copy (a transform, set through the CSSOM). */}
          <pre aria-hidden="true" data-highlight className="pointer-events-none absolute inset-0 overflow-hidden px-3 py-2 font-mono text-sm leading-6 whitespace-pre text-fg pointer-coarse:text-base">
            <code ref={layer} className="block">
              <Tokens tokens={tokens} />
              {/* A last empty line still takes its height. */}
              {"\n "}
            </code>
          </pre>
          <Textarea
            rows={rows}
            wrap="off"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className="relative resize-y rounded-l-none! border-0! bg-transparent! font-mono text-transparent! caret-fg focus-visible:outline-none"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onBlur={() => {
              const trimmed = trimSource(value);
              if (trimmed !== value) onChange(trimmed);
            }}
            onScroll={(e) => {
              const { scrollTop, scrollLeft } = e.currentTarget;
              if (gutter.current !== null) gutter.current.scrollTop = scrollTop;
              if (layer.current !== null) layer.current.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
            }}
          />
        </div>
      </div>
    </Field>
  );
}

/**
 * Code to read, highlighted: line numbers beside each line, in a box that scrolls. The numbers are CSS counters, so a
 * copy of the code does not copy them. The box can take focus, so a keyboard can scroll it.
 */
export function CodeView({ code, label }: { code: string; label: string }) {
  const lines = useMemo(() => tokenLines(code), [code]);
  return (
    <pre
      tabIndex={0}
      role="region"
      aria-label={label}
      data-scroll
      className="max-h-80 overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-xs leading-5 text-fg"
    >
      <code className="grid grid-cols-[auto_1fr] [counter-reset:line]">
        {lines.map((line, i) => (
          <span key={i} className="contents">
            <span aria-hidden="true" className="pr-3 text-right text-muted [counter-increment:line] before:content-[counter(line)]" />
            <span className="whitespace-pre">{line.length === 0 ? " " : <Tokens tokens={line} />}</span>
          </span>
        ))}
      </code>
    </pre>
  );
}
