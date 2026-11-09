import { fullTime, relativeTime } from "../format.js";

/**
 * A moment as people read it: "3 minutes ago", or the date for anything older than a week. The full local date and
 * time, with the time zone, shows on hover. `text` puts the relative time in a sentence, such as "Updated 3 minutes ago".
 */
export function Time({ at, text }: { at: number; text?: (when: string) => string }) {
  const when = relativeTime(at);
  return (
    <time dateTime={new Date(at).toISOString()} title={fullTime(at)}>
      {text === undefined ? when : text(when)}
    </time>
  );
}
