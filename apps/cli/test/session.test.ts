import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";

import {
  SESSION_TTL_SECONDS,
  issueSession,
  readOrCreateSessionKey,
  sessionCookieName,
  verifySession,
} from "../src/service/session.ts";

describe("browser sessions", () => {
  it("survive a new process because the secret is read from the state directory", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "ballast-session-"));
      try {
        const first = yield* readOrCreateSessionKey(dir);
        const second = yield* readOrCreateSessionKey(dir);
        expect(second).toBe(first);
        expect(verifySession(second, issueSession(first))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)));

  it("fail after the secret rotates", () => {
    const token = issueSession("a");
    expect(verifySession("a", token)).toBe(true);
    expect(verifySession("b", token)).toBe(false);
  });

  it("reject tampered and expired tokens", () => {
    const now = Date.now();
    const token = issueSession("secret", now);
    const [expires, signature] = token.split(".") as [string, string];
    expect(verifySession("secret", `${Number(expires) + 1}.${signature}`, now)).toBe(false);
    expect(verifySession("secret", `${expires}.x${signature}`, now)).toBe(false);
    expect(verifySession("secret", "not-a-session", now)).toBe(false);
    expect(verifySession("secret", token, now + SESSION_TTL_SECONDS * 1000 + 1)).toBe(false);
  });

  it("name the cookie per port so one host's services do not overwrite each other", () => {
    expect(sessionCookieName(47832)).not.toBe(sessionCookieName(47833));
  });
});
