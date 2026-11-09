import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";

/** The kind prefix of a project token (for /api/v1) and of an admin token (for /api/admin). */
export const PROJECT_TOKEN_PREFIX = "pbp_";
export const ADMIN_TOKEN_PREFIX = "pba_";
/** How much of a token a list shows: the kind prefix and 8 more characters (48 of its 256 random bits). */
export const TOKEN_DISPLAY_LENGTH = 12;

/** 32 random bytes as base64url: a session cookie value, or the random part of a token. */
export function randomSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** The SHA-256 of a token or session value, in hex. The database stores only this. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Compares two secrets in constant time. It hashes both first, so inputs of different lengths compare as unequal
 * without throwing, and the time does not depend on where they differ.
 */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

// scrypt with N = 2^15, r = 8, p = 1: about 32 MiB and 50 ms per hash on the build host.
const LN = 15;
const R = 8;
const P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const HASH = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

function scrypt(password: string, salt: Buffer, keylen: number, ln: number, r: number, p: number): Promise<Buffer> {
  const N = 2 ** ln;
  // Node refuses N = 2^15, r = 8 under its default 32 MiB limit, so allow twice the working memory.
  const options: ScryptOptions = { N, r, p, maxmem: 2 * 128 * N * r };
  return new Promise((resolve, reject) => {
    scryptCallback(password.normalize("NFC"), salt, keylen, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Hashes a password into a self-describing string: `$scrypt$ln=15,r=8,p=1$<salt>$<key>`, both base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, KEY_BYTES, LN, R, P);
  return `$scrypt$ln=${LN},r=${R},p=${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Checks a password against a stored hash in constant time. A malformed hash never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const m = HASH.exec(stored);
  if (!m) return false;
  const [, ln, r, p, salt = "", key = ""] = m;
  // Bounds keep a damaged row from asking for gigabytes.
  if (Number(ln) < 10 || Number(ln) > 20 || Number(r) < 1 || Number(r) > 16 || Number(p) < 1 || Number(p) > 4) return false;
  const expected = Buffer.from(key, "base64url");
  if (expected.length < 16) return false;
  const actual = await scrypt(password, Buffer.from(salt, "base64url"), expected.length, Number(ln), Number(r), Number(p));
  return timingSafeEqual(actual, expected);
}
