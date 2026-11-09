import { describe, expect, it } from "vitest";
import { uuidv7 } from "../src/db/ids.js";

describe("uuidv7", () => {
  it("is a version 7, variant 10 UUID", () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("starts with the time in milliseconds", () => {
    const t = 1_762_400_000_123;
    const hex = uuidv7(t).replace(/-/g, "").slice(0, 12);
    expect(parseInt(hex, 16)).toBe(t);
  });

  it("sorts by time across milliseconds and is unique", () => {
    const ids = [uuidv7(1000), uuidv7(2000), uuidv7(3000)];
    expect([...ids].sort()).toEqual(ids);
    const many = new Set(Array.from({ length: 1000 }, () => uuidv7(5000)));
    expect(many.size).toBe(1000);
  });
});
