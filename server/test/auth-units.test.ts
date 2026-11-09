import { describe, expect, it } from "vitest";
import { hashPassword, randomSecret, safeEqual, sha256Hex, verifyPassword } from "../src/auth/crypto.js";
import { RateLimiter } from "../src/auth/ratelimit.js";
import { PrefbaseError } from "../src/domain/index.js";
import { requireInteractiveForFunction } from "../src/http/auth.js";

describe("safeEqual", () => {
  it("compares the digests, so inputs of different lengths are unequal and never throw", () => {
    expect(safeEqual("short", "a much longer secret value")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
    expect(safeEqual("same-secret", "same-secret")).toBe(true);
    expect(safeEqual("same-secret", "same-secreT")).toBe(false);
  });
});

describe("randomSecret and sha256Hex", () => {
  it("makes 32 random bytes as base64url, and hashes to 64 hex characters", () => {
    const a = randomSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomSecret()).not.toBe(a);
    expect(sha256Hex(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("password hashing", () => {
  it("stores a self-describing scrypt string with a fresh salt, and verifies only the right password", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(hash).toMatch(/^\$scrypt\$ln=15,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
    expect(hash).not.toContain("correct");
    expect(await hashPassword("correct horse battery staple")).not.toBe(hash);
    expect(await verifyPassword("correct horse battery staple", hash)).toBe(true);
    expect(await verifyPassword("correct horse battery stapler", hash)).toBe(false);
  });

  it("never matches a malformed or out-of-bounds hash", async () => {
    for (const stored of ["", "plain", "$scrypt$ln=15,r=8,p=1$c2FsdA$", "$scrypt$ln=30,r=8,p=1$c2FsdHNhbHRzYWx0$a2V5a2V5a2V5a2V5a2V5a2V5"]) {
      expect(await verifyPassword("anything", stored)).toBe(false);
    }
  });
});

describe("requireInteractiveForFunction", () => {
  it("refuses a token without the functions scope whose input holds function source, and lets a person, a scoped token or input without function source through", () => {
    const refused = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        return err instanceof PrefbaseError ? `${err.status} ${err.code}` : "other";
      }
      return "allowed";
    };
    const token = { method: "token", name: "cli", actor: "token:t", tokenId: "t", functions: false } as const;
    expect(refused(() => requireInteractiveForFunction(token, true))).toBe("403 function_needs_session");
    expect(refused(() => requireInteractiveForFunction(token, false))).toBe("allowed");
    expect(refused(() => requireInteractiveForFunction({ ...token, functions: true }, true))).toBe("allowed");
    expect(refused(() => requireInteractiveForFunction({ method: "session", name: "root", actor: "admin:root", sessionId: "s" }, true))).toBe("allowed");
    expect(refused(() => requireInteractiveForFunction({ method: "proxy", name: "alice", actor: "proxy:alice" }, true))).toBe("allowed");
  });
});

describe("RateLimiter", () => {
  it("allows a number of attempts per key in the window, then says how long to wait", () => {
    const clock = { t: 0 };
    const limiter = new RateLimiter({ perKey: 3, global: 100, windowMs: 60_000, now: () => clock.t });
    expect([limiter.hit("a"), limiter.hit("a"), limiter.hit("a")]).toEqual([0, 0, 0]);
    clock.t = 10_000;
    expect(limiter.hit("a")).toBe(50);
    expect(limiter.hit("b")).toBe(0);
    clock.t = 60_001;
    expect(limiter.hit("a")).toBe(0);
  });

  it("caps all keys together", () => {
    const clock = { t: 0 };
    const limiter = new RateLimiter({ perKey: 10, global: 4, windowMs: 60_000, now: () => clock.t });
    expect(["a", "b", "c", "d"].map((k) => limiter.hit(k))).toEqual([0, 0, 0, 0]);
    expect(limiter.hit("e")).toBe(60);
    clock.t = 60_001;
    expect(limiter.hit("e")).toBe(0);
  });
});
