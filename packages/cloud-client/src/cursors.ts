import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { RelayStreamRef, relayStreamKey } from "@ballast/cloud-protocol";

import { readJson, writeJsonAtomic } from "./fs.ts";

/**
 * The last relay entry sequence a stream handed to its listeners, per stream.
 *
 * The cloud keeps no acks: the client is the only one that knows what it has
 * processed, so it persists the cursor here and resumes each stream with
 * `?after=<cursor>`. A missing entry means "start live".
 */
export interface RelayCursorStoreService {
  readonly get: (stream: RelayStreamRef) => Effect.Effect<number | undefined>;
  readonly set: (stream: RelayStreamRef, seq: number) => Effect.Effect<void>;
  readonly delete: (stream: RelayStreamRef) => Effect.Effect<void>;
}

export class RelayCursorStore extends Context.Service<
  RelayCursorStore,
  RelayCursorStoreService
>()("ballast/cloud-client/RelayCursorStore") {}

const CursorFile = Schema.Struct({
  version: Schema.optionalKey(Schema.Literal(1)),
  cursors: Schema.Record(Schema.String, Schema.Number),
});

export const relayCursorsPath = (path: Path.Path, dataDir: string): string =>
  path.join(dataDir, "relay-cursors.json");

const decodeCursors = (value: unknown): ReadonlyMap<string, number> => {
  const parsed = Option.getOrUndefined(Schema.decodeUnknownOption(CursorFile)(value));
  return new Map(Object.entries(parsed?.cursors ?? {}));
};

const encodeCursors = (cursors: ReadonlyMap<string, number>): unknown => ({
  version: 1,
  cursors: Object.fromEntries(cursors),
});

/**
 * A cursor store backed by `relay-cursors.json` next to `cloud.json`.
 *
 * Every update is written atomically with mode 0600. A missing or unreadable
 * file simply means no stream has a cursor yet.
 */
export const makeFileRelayCursorStore = (
  dataDir: string,
): Effect.Effect<
  RelayCursorStoreService,
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const file = relayCursorsPath(path, dataDir);
    const loaded = yield* readJson(file).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "[cloud:relay] ignoring unreadable cursor file " + file,
          String(cause),
        ).pipe(Effect.as(undefined)),
      ),
    );
    const platform = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
    >();
    const provide = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
      >,
    ): Effect.Effect<A, E> => Effect.provideContext(effect, platform);
    const state = yield* Ref.make(decodeCursors(loaded));
    const lock = yield* Semaphore.make(1);

    const get = (stream: RelayStreamRef): Effect.Effect<number | undefined> =>
      Effect.map(Ref.get(state), (cursors) => cursors.get(relayStreamKey(stream)));

    const persist = (cursors: ReadonlyMap<string, number>): Effect.Effect<void> =>
      provide(writeJsonAtomic(file, encodeCursors(cursors), 0o600)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("[cloud:relay] could not persist relay cursors", String(cause)),
        ),
      );

    const set = (stream: RelayStreamRef, seq: number): Effect.Effect<void> =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const key = relayStreamKey(stream);
          const current = yield* Ref.get(state);
          if ((current.get(key) ?? -1) >= seq) return;
          const next = new Map(current);
          next.set(key, seq);
          yield* Ref.set(state, next);
          yield* persist(next);
        }),
      );

    const remove = (stream: RelayStreamRef): Effect.Effect<void> =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const key = relayStreamKey(stream);
          const current = yield* Ref.get(state);
          if (!current.has(key)) return;
          const next = new Map(current);
          next.delete(key);
          yield* Ref.set(state, next);
          yield* persist(next);
        }),
      );

    return { get, set, delete: remove };
  });

/** An in-memory cursor store for tests and short-lived processes. */
export const makeMemoryRelayCursorStore = (): Effect.Effect<RelayCursorStoreService> =>
  Effect.gen(function* () {
    const state = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    return {
      get: (stream) =>
        Effect.map(Ref.get(state), (cursors) => cursors.get(relayStreamKey(stream))),
      set: (stream, seq) =>
        Ref.update(state, (cursors) => {
          const key = relayStreamKey(stream);
          if ((cursors.get(key) ?? -1) >= seq) return cursors;
          const next = new Map(cursors);
          next.set(key, seq);
          return next;
        }),
      delete: (stream) =>
        Ref.update(state, (cursors) => {
          const key = relayStreamKey(stream);
          if (!cursors.has(key)) return cursors;
          const next = new Map(cursors);
          next.delete(key);
          return next;
        }),
    };
  });

export const RelayCursorStoreMemory: Layer.Layer<RelayCursorStore> = Layer.effect(
  RelayCursorStore,
  makeMemoryRelayCursorStore(),
);

export const RelayCursorStoreFile = (
  dataDir: string,
): Layer.Layer<
  RelayCursorStore,
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> => Layer.effect(RelayCursorStore, makeFileRelayCursorStore(dataDir));
