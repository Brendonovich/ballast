import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashSet from "effect/HashSet";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { WebSocket } from "ws";
import type { RelayServerMessage, RelayStreamRef } from "@ballast/cloud-protocol";
import {
  RelayServerMessage as RelayServerMessageSchema,
  encodeRelayClientMessage,
  relayStreamKey,
  relayStreamPath,
} from "@ballast/cloud-protocol";

import type { CloudTokenSource } from "./index.ts";
import type { RelayCursorStoreService } from "./cursors.ts";

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const backoffMs = (attempt: number): number =>
  Math.min(1000 * 2 ** Math.min(attempt, 5), 30_000);

const relayUrl = (
  baseUrl: string,
  stream: RelayStreamRef,
  after: number | undefined,
): string => {
  const url = new URL(baseUrl.replace(/\/$/, ""));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = relayStreamPath(stream);
  if (after !== undefined) url.searchParams.set("after", String(after));
  return url.toString();
};

export type CloudRelayListener = (message: RelayServerMessage) => Effect.Effect<void>;

export interface CloudRelay {
  /**
   * Completes after the first stream this relay opens has said hello. It stays
   * pending while no stream is open; there is no machine-wide socket anymore.
   */
  readonly ready: Effect.Effect<void>;
  /** Keep one stream connected for the scope's lifetime. */
  readonly open: (stream: RelayStreamRef) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * Keep one stream connected and hand every entry to `listener`. The cursor
   * advances (and persists) only after the listener finishes the entry. Several
   * listeners may read the same stream.
   */
  readonly listen: (
    stream: RelayStreamRef,
    listener: CloudRelayListener,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export interface CloudRelayOptions {
  readonly baseUrl: string;
  readonly tokens: CloudTokenSource;
  readonly cursors: RelayCursorStoreService;
}

interface StreamState {
  readonly stream: RelayStreamRef;
  readonly cursor: Ref.Ref<number | undefined>;
  readonly socket: Ref.Ref<WebSocket | undefined>;
  readonly listeners: Set<CloudRelayListener>;
  readonly pending: Array<RelayServerMessage>;
  readonly lines: Queue.Queue<string>;
  seen: {
    readonly ids: HashSet.HashSet<string>;
    readonly order: ReadonlyArray<string>;
  };
  /** Serializes entry delivery and the replay drain. */
  readonly delivery: Semaphore.Semaphore;
}

interface StreamRuntime {
  readonly state: StreamState;
  readonly scope: Scope.Closeable;
  readonly accessors: number;
}

const pendingEntry = (
  message: RelayServerMessage,
): message is Extract<RelayServerMessage, { _tag: "event" | "webhook_delivery" }> =>
  message._tag === "event" || message._tag === "webhook_delivery";

const entryId = (message: RelayServerMessage): string | undefined =>
  message._tag === "event"
    ? message.envelope.id
    : message._tag === "webhook_delivery"
      ? message.delivery.deliveryId
      : undefined;

/**
 * One WebSocket per relay stream. The cloud routes nothing by machine; any
 * signed-in agent may read every stream of its account, and each stream is a
 * cursor-replayable log.
 */
export const startCloudRelay = (
  options: CloudRelayOptions,
): Effect.Effect<CloudRelay, never, Scope.Scope> =>
  Effect.gen(function* () {
    const relayScope = yield* Scope.Scope;
    const ready = yield* Deferred.make<void>();
    const streams = yield* Ref.make<ReadonlyMap<string, StreamRuntime>>(new Map());
    const registry = yield* Semaphore.make(1);

    const advanceCursor = (
      state: StreamState,
      seq: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state.cursor);
        if (current !== undefined && current >= seq) return;
        yield* Ref.set(state.cursor, seq);
        yield* options.cursors.set(state.stream, seq);
      });

    const seenBefore = (state: StreamState, id: string): boolean =>
      HashSet.has(state.seen.ids, id);

    const remember = (state: StreamState, id: string): Effect.Effect<void> =>
      Effect.sync(() => {
        if (HashSet.has(state.seen.ids, id)) return;
        const order = [...state.seen.order, id];
        if (order.length <= 2048) {
          state.seen = { ids: HashSet.add(state.seen.ids, id), order };
          return;
        }
        const oldest = order[0];
        const rest = order.slice(1);
        const ids =
          oldest === undefined
            ? state.seen.ids
            : HashSet.remove(state.seen.ids, oldest);
        state.seen = { ids: HashSet.add(ids, id), order: rest };
      });

    /** Deliver buffered entries in order, stopping when no listener remains. */
    const drain = (state: StreamState): Effect.Effect<void> =>
      Effect.gen(function* () {
        while (state.pending.length > 0) {
          if (state.listeners.size === 0) return;
          const message = state.pending[0];
          if (message === undefined) return;
          const listeners = [...state.listeners];
          let delivered = false;
          for (const listener of listeners) {
            // A listener's scope may close while it is waiting on a slow
            // predecessor; never call one that has already gone away.
            if (!state.listeners.has(listener)) continue;
            delivered = true;
            yield* listener(message).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "[cloud:relay] listener failed for " + relayStreamKey(state.stream),
                  String(cause),
                ),
              ),
            );
          }
          // No listener received the entry (all scopes closed meanwhile), so
          // keep it buffered and leave the cursor untouched.
          if (!delivered) return;
          state.pending.shift();
          if (pendingEntry(message)) yield* advanceCursor(state, message.seq);
        }
      });

    const handleMessage = (
      state: StreamState,
      message: RelayServerMessage,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (message._tag === "hello") {
          // A client that starts live has already chosen to skip everything
          // up to `head`; record that as its baseline so a later reconnect
          // replays events published while it was away instead of skipping
          // them with a fresh, cursor-less connection.
          const cursor = yield* Ref.get(state.cursor);
          if (cursor === undefined) {
            yield* Ref.set(state.cursor, message.head);
            yield* options.cursors.set(state.stream, message.head);
          } else if (cursor > message.head) {
            // The stream was recreated; the cloud replays it from the start.
            yield* Ref.set(state.cursor, 0);
            yield* options.cursors.set(state.stream, 0);
          }
          if (message.gap) {
            yield* Effect.logWarning(
              "[cloud:relay] " +
                relayStreamKey(state.stream) +
                " lost entries before the cursor (oldest " +
                (message.oldest ?? "none") +
                ", cursor " +
                (yield* Ref.get(state.cursor)) +
                ")",
            );
          }
          console.log(
            "[cloud:relay] " +
              relayStreamKey(state.stream) +
              " connected (head " +
              message.head +
              ", oldest " +
              (message.oldest ?? "none") +
              ")",
          );
          yield* Deferred.done(ready, Exit.void);
          return;
        }

        if (message._tag === "ping") {
          const socket = yield* Ref.get(state.socket);
          if (socket !== undefined && socket.readyState === WebSocket.OPEN) {
            socket.send(encodeRelayClientMessage({ _tag: "pong", at: message.at }));
          }
          return;
        }

        if (message._tag === "subscription_revoked") {
          // A control message: never buffered or replayed, and it does not
          // move the cursor.
          for (const listener of [...state.listeners]) {
            yield* listener(message).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "[cloud:relay] listener failed for " + relayStreamKey(state.stream),
                  String(cause),
                ),
              ),
            );
          }
          return;
        }

        // Entries are delivered strictly in order. A duplicate event that was
        // already handed to a listener can move the cursor without delivery.
        const id = entryId(message);
        if (id !== undefined && seenBefore(state, id)) {
          if (message._tag === "event" || message._tag === "webhook_delivery") {
            yield* state.delivery.withPermits(1)(advanceCursor(state, message.seq));
          }
          return;
        }
        if (id !== undefined) yield* remember(state, id);
        yield* state.delivery.withPermits(1)(
          Effect.gen(function* () {
            state.pending.push(message);
            yield* drain(state);
          }),
        );
      });

    const handleLine = (state: StreamState, line: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const message = yield* Effect.try({
          try: () => Schema.decodeUnknownSync(Schema.fromJsonString(RelayServerMessageSchema))(line),
          catch: (cause) => errorMessage(cause),
        }).pipe(
          Effect.catch((reason) =>
            Effect.logWarning("[cloud:relay] ignoring invalid relay message", reason).pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (message === undefined) return;
        yield* handleMessage(state, message);
      });

    const connect = (state: StreamState): Effect.Effect<void> =>
      Effect.gen(function* () {
        let attempt = 0;
        while (true) {
          const token = yield* options.tokens.accessToken;
          if (token === undefined) {
            const delay = backoffMs(attempt);
            attempt += 1;
            yield* Effect.sleep(delay);
            continue;
          }
          const after = yield* Ref.get(state.cursor);
          const socket = new WebSocket(relayUrl(options.baseUrl, state.stream, after), {
            headers: { authorization: "Bearer " + token },
          });
          yield* Ref.set(state.socket, socket);
          const closed = yield* Deferred.make<void>();

          socket.on("open", () => {
            attempt = 0;
          });
          socket.on("message", (data) => {
            Queue.offerUnsafe(state.lines, String(data));
          });
          socket.on("error", (cause) => {
            console.log(
              "[cloud:relay] " +
                relayStreamKey(state.stream) +
                " error: " +
                cause.message,
            );
          });
          socket.on("close", (code, reason) => {
            console.log(
              "[cloud:relay] " +
                relayStreamKey(state.stream) +
                " closed (" +
                code +
                (reason.length === 0 ? "" : " " + reason.toString()) +
                ")",
            );
            Deferred.doneUnsafe(closed, Exit.void);
          });

          yield* Deferred.await(closed);
          yield* Ref.set(state.socket, undefined);
          const delay = backoffMs(attempt);
          attempt += 1;
          console.log(
            "[cloud:relay] " +
              relayStreamKey(state.stream) +
              " reconnecting in " +
              delay +
              "ms",
          );
          yield* Effect.sleep(delay);
        }
      });

    const runStream = (state: StreamState): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const socket = yield* Ref.get(state.socket);
            socket?.close();
          }),
        );
        yield* Stream.fromQueue(state.lines).pipe(
          Stream.runForEach((line) => handleLine(state, line)),
          Effect.forkScoped,
        );
        yield* connect(state).pipe(Effect.forkScoped);
      });

    const makeState = (
      stream: RelayStreamRef,
      cursor: number | undefined,
    ): Effect.Effect<StreamState> =>
      Effect.gen(function* () {
        const cursorRef = yield* Ref.make(cursor);
        const socketRef = yield* Ref.make<WebSocket | undefined>(undefined);
        const lines = yield* Queue.unbounded<string>();
        const delivery = yield* Semaphore.make(1);
        return {
          stream,
          cursor: cursorRef,
          socket: socketRef,
          listeners: new Set(),
          pending: [],
          lines,
          seen: { ids: HashSet.empty(), order: [] },
          delivery,
        } satisfies StreamState;
      });

    const acquire = (stream: RelayStreamRef): Effect.Effect<StreamRuntime, never, Scope.Scope> =>
      Effect.gen(function* () {
        const key = relayStreamKey(stream);
        const runtime = yield* registry.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(streams);
            const existing = current.get(key);
            if (existing !== undefined) {
              const next = { ...existing, accessors: existing.accessors + 1 };
              yield* Ref.set(streams, new Map(current).set(key, next));
              return next;
            }
            const stored = yield* options.cursors.get(stream);
            const state = yield* makeState(stream, stored);
            const streamScope = yield* Scope.fork(relayScope, "parallel");
            yield* runStream(state).pipe(
              Effect.provideService(Scope.Scope, streamScope),
              Effect.onError(() => Scope.close(streamScope, Exit.void)),
            );
            const created: StreamRuntime = { state, scope: streamScope, accessors: 1 };
            yield* Ref.set(streams, new Map(current).set(key, created));
            return created;
          }),
        );

        yield* Effect.addFinalizer(() =>
          registry.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(streams);
              const existing = current.get(key);
              if (existing === undefined) return;
              if (existing.accessors > 1) {
                yield* Ref.set(
                  streams,
                  new Map(current).set(key, {
                    ...existing,
                    accessors: existing.accessors - 1,
                  }),
                );
                return;
              }
              const next = new Map(current);
              next.delete(key);
              yield* Ref.set(streams, next);
              yield* Scope.close(existing.scope, Exit.void);
            }),
          ),
        );

        return runtime;
      });

    const open = (stream: RelayStreamRef): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function* () {
        yield* acquire(stream);
      });

    const listen = (
      stream: RelayStreamRef,
      listener: CloudRelayListener,
    ): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function* () {
        const runtime = yield* acquire(stream);
        runtime.state.listeners.add(listener);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            runtime.state.listeners.delete(listener);
          }),
        );
        yield* runtime.state.delivery
          .withPermits(1)(drain(runtime.state))
          .pipe(Effect.forkIn(runtime.scope));
      });

    return { ready: Deferred.await(ready), open, listen };
  });
