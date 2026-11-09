import { Fragment } from "react";

/**
 * A key or a user id that may be long: a line breaks after a '_', '.', '-', '@' or '/' before it breaks inside a word.
 * The break points are <wbr> elements, so a copy of the text holds no extra character.
 */
export function Key({ children }: { children: string }) {
  // Each separator stays at the end of its part. (No lookbehind: Safari before 16.4 cannot parse one.)
  const parts: string[] = [];
  for (const piece of children.split(/([._\-@/])/)) {
    if (/^[._\-@/]$/.test(piece) && parts.length > 0) parts[parts.length - 1] += piece;
    else if (piece !== "") parts.push(piece);
  }
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </>
  );
}
