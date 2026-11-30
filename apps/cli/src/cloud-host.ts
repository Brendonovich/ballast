import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { CloudStatus } from "@ballast/agent-protocol";
import type { CloudRelay } from "@ballast/cloud-client";
import {
  makeCloudApi,
  makeFileRelayCursorStore,
  readCloudSession,
  startCloudRelay,
} from "@ballast/cloud-client";
import type { ServiceDriverHost } from "@ballast/integration-sdk";

export const emptyCloudHost: ServiceDriverHost["cloud"] = {
  status: Effect.succeed<CloudStatus>({ state: "signed-out" }),
  baseUrl: Effect.succeed(undefined),
  accessToken: Effect.succeed(undefined),
  api: Effect.succeed(undefined),
  relay: Effect.succeed(undefined),
  noteEvent: () => Effect.void,
};

/**
 * The cloud host for a standalone CLI process: the stored session, with the
 * relay opened lazily so a run that never uses cloud mode never connects.
 * The long-running service uses CloudLink instead.
 */
export const makeCliCloudHost = (
  dataDir: string,
  cloudUrl: string | undefined,
  scope: Scope.Scope,
): Effect.Effect<
  ServiceDriverHost["cloud"],
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom | Scope.Scope
> =>
  Effect.gen(function* () {
    const session = yield* readCloudSession(dataDir).pipe(
      // An older or unreadable session file must not stop a run: the machine
      // simply looks signed out, and cloud-mode connections report it.
      Effect.catchCause(() => Effect.succeed(undefined)),
    );
    if (session === undefined) return emptyCloudHost;
    const baseUrl = cloudUrl ?? session.url;
    const tokens = {
      accessToken: Effect.succeed(session.accessToken),
      refresh: Effect.succeed(false),
    };
    const api = makeCloudApi({ baseUrl, tokens });
    const cursors = yield* makeFileRelayCursorStore(dataDir);
    const relayRef = yield* Ref.make<CloudRelay | undefined>(undefined);
    const relay = Effect.gen(function* () {
      const existing = yield* Ref.get(relayRef);
      if (existing !== undefined) return existing;
      const created = yield* startCloudRelay({
        baseUrl,
        tokens,
        cursors,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* Ref.set(relayRef, created);
      return created;
    });
    return {
      status: Effect.succeed<CloudStatus>({ state: "signed-in" }),
      baseUrl: Effect.succeed(baseUrl),
      accessToken: Effect.succeed(session.accessToken),
      api: Effect.succeed(api),
      relay,
      noteEvent: () => Effect.void,
    };
  });
