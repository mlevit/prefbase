export interface RateLimitOptions {
  /** Attempts one key may make in a window. */
  perKey: number;
  /** Attempts all keys together may make in a window. */
  global: number;
  windowMs: number;
  now: () => number;
}

/** The limit for setup and sign-in: 10 attempts per client address and 100 in all, per 5 minutes. */
export const AUTH_RATE_LIMIT = { perKey: 10, global: 100, windowMs: 5 * 60_000 };

/**
 * An in-memory sliding-window limiter. It forgets everything on restart, and each process counts on its own.
 * shortcut: one process only; move the counts to the database if Prefbase ever runs as several processes.
 */
export class RateLimiter {
  private readonly keys = new Map<string, number[]>();
  private all: number[] = [];

  constructor(private readonly options: RateLimitOptions) {}

  /** Records an attempt for `key`. Returns 0 when it is allowed, else the whole seconds to wait. A refused attempt is not recorded. */
  hit(key: string): number {
    const { perKey, global, windowMs, now } = this.options;
    const t = now();
    const since = t - windowMs;
    this.all = this.all.filter((at) => at > since);
    const mine = (this.keys.get(key) ?? []).filter((at) => at > since);

    const full = mine.length >= perKey ? mine : this.all.length >= global ? this.all : null;
    if (full !== null) {
      this.keys.set(key, mine);
      return Math.max(1, Math.ceil(((full[0] ?? t) + windowMs - t) / 1000));
    }
    mine.push(t);
    this.all.push(t);
    this.keys.set(key, mine);
    if (this.keys.size > 10_000) this.sweep(since);
    return 0;
  }

  /** Drops keys with no attempt in the window, so many one-off addresses do not grow the map for ever. */
  private sweep(since: number): void {
    for (const [key, times] of this.keys) {
      if ((times.at(-1) ?? 0) <= since) this.keys.delete(key);
    }
  }
}
