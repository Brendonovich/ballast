import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { readText, writeTextAtomic } from "./fs.ts";

/**
 * Browser sessions (the OpenCode model): the cookie holds an expiring HMAC of
 * its own expiry, signed with a secret kept in the state directory, instead of
 * the per-run service token. Sessions therefore survive service restarts and
 * browser restarts, and rotating the secret revokes all of them.
 */
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const SESSION_KEY_FILE = "session.key";
const DERIVE = "ballast-session-v1";

/** Browsers share cookies across ports on one host, so the name carries the port. */
export const sessionCookieName = (port: number): string => `ballast_session_${port}`;

const signingKey = (secret: string): Buffer =>
  createHmac("sha256", secret).update(DERIVE).digest();

const sign = (secret: string, payload: string): string =>
  createHmac("sha256", signingKey(secret)).update(payload).digest("base64url");

export const issueSession = (secret: string, now = Date.now()): string => {
  const expires = String(Math.floor(now / 1000) + SESSION_TTL_SECONDS);
  return `${expires}.${sign(secret, expires)}`;
};

export const verifySession = (secret: string, token: string, now = Date.now()): boolean => {
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const expiresText = parts[0] ?? "";
  const expires = Number(expiresText);
  if (!Number.isSafeInteger(expires) || expires * 1000 <= now) return false;
  const expected = Buffer.from(sign(secret, expiresText));
  const actual = Buffer.from(parts[1] ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

/**
 * The persistent signing secret. Read once at startup and reused; deleting the
 * file signs every browser out on the next start.
 */
export const readOrCreateSessionKey = (
  stateDir: string,
): Effect.Effect<
  string,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const file = path.join(stateDir, SESSION_KEY_FILE);
    const existing = yield* readText(file).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const value = existing?.trim();
    if (value !== undefined && value.length > 0) return value;
    const created = randomBytes(32).toString("base64url");
    yield* writeTextAtomic(file, created + "\n");
    return created;
  });
