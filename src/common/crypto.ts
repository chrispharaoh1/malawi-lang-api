import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';

// argon2id with the library defaults (OWASP-recommended parameters).
const HASH_OPTIONS = { type: argon2.argon2id } as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, HASH_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    // Malformed hash: treat as a failed match, never as a server error.
    return false;
  }
}

/** A random, URL-safe token. 48 bytes = 64 characters. */
export function generateToken(bytes = 48): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Keyed hash (HMAC-SHA256, hex) for storing tokens. Only this hash goes in the database,
 * so a database leak does not reveal usable tokens. `purpose` keeps hashes of different
 * token kinds apart.
 */
export function hmacToken(key: string, purpose: string, token: string): string {
  return createHmac('sha256', key).update(`${purpose}:${token}`).digest('hex');
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
