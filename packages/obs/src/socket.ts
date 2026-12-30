import { ConnectionError, OBSError, OBSSocket } from "@sceneify/core";
import * as OBSWebSocket from "@sceneify/core/obs-websocket";
import { Deferred, Duration, Effect, Exit, Fiber, Queue, Ref, Stream, type Cause } from "effect";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

export interface ReconnectingOBSConnectionOptions {
  readonly reconnectDelay?: Duration.Input;
  /** Report connection lifecycle changes without depending on Ballast types. */
  readonly onStatus?: (status: "connected" | "reconnecting", detail?: string) => void;
  /** Override opening one connection's OBSSocket for tests or alternate transports. */
  readonly createSocket?: (
    config: OBSWebSocket.OBSSocketConfig,
  ) => Effect.Effect<OBSSocket.OBSSocket, unknown, Scope.Scope>;
}

interface EventSubscriber {
  readonly event: keyof OBSSocket.OBSEventTypes;
  readonly queue: Queue.Queue<unknown, Cause.Done>;
  connection?: ActiveConnection | undefined;
  fiber?: Fiber.Fiber<void, never> | undefined;
}

interface ActiveConnection {
  readonly socket: OBSSocket.OBSSocket;
  readonly scope: Scope.Closeable;
}

const defaultReconnectDelay = Duration.seconds(3);

const describeError = (error: unknown, fallback: string): string => {
  if (error instanceof Error) {
    if (error.message.length > 0) return error.message;
    const cause = (error as { readonly cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.length > 0) return cause.message;
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "number") return fallback + " (code " + code + ")";
    return fallback;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown; readonly code?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) {
      return record.message;
    }
    if (typeof record.code === "number") return fallback + " (code " + record.code + ")";
  }
  if (typeof error === "string" && error.length > 0) return error;
  return fallback;
};

const createDefaultSocket = (
  config: OBSWebSocket.OBSSocketConfig,
): Effect.Effect<OBSSocket.OBSSocket, ConnectionError, Scope.Scope> =>
  OBSWebSocket.make(config).pipe(
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
  );

/**
 * A stable OBSSocket backed by Sceneify's Effect Socket OBS WebSocket client.
 * Each connection attempt gets its own scoped OBSSocket; calls, batches, and
 * event streams survive reconnects. The initial connection failure still fails
 * resource connect.
 */
export const connectReconnectingOBS = (
  config: OBSWebSocket.OBSSocketConfig,
  options: ReconnectingOBSConnectionOptions = {},
): Effect.Effect<OBSSocket.OBSSocket, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const createSocket = options.createSocket ?? createDefaultSocket;
    const reconnectDelay = options.reconnectDelay ?? defaultReconnectDelay;
    const reportStatus = options.onStatus ?? (() => {});

    const subscribers = new Set<EventSubscriber>();
    let activeConnection: ActiveConnection | undefined;
    let stopping = false;

    const attachSubscriber = (
      subscriber: EventSubscriber,
      connection: ActiveConnection,
    ): Effect.Effect<void> => {
      if (subscriber.connection === connection) return Effect.void;
      subscriber.connection = connection;
      return connection.socket.events(subscriber.event).pipe(
        Stream.runForEach((data) =>
          Effect.sync(() => {
            Queue.offerUnsafe(subscriber.queue, data);
          }),
        ),
        Effect.forkIn(connection.scope),
        Effect.tap((fiber) =>
          Effect.sync(() => {
            subscriber.fiber = fiber;
          }),
        ),
        Effect.asVoid,
      );
    };

    const openConnection = (): Effect.Effect<ActiveConnection, unknown> =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const socket = yield* createSocket(config).pipe(
          Scope.provide(scope),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
          ),
        );
        const connection: ActiveConnection = { socket, scope };
        activeConnection = connection;
        yield* Effect.forEach(
          Array.from(subscribers),
          (subscriber) => attachSubscriber(subscriber, connection),
          { discard: true },
        );
        return connection;
      });

    const connectedRef = yield* Ref.make(
      yield* Deferred.make<OBSSocket.OBSSocket, never>(),
    );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        stopping = true;
        const connection = activeConnection;
        activeConnection = undefined;
        if (connection !== undefined) {
          yield* Scope.close(connection.scope, Exit.void);
        }
      }),
    );

    const initialConnection = yield* openConnection();
    const initialDeferred = yield* Ref.get(connectedRef);
    yield* Deferred.succeed(initialDeferred, initialConnection.socket);

    // Sceneify OBSSocket event streams end when their connection closes, so
    // draining one acts as a native connection-close signal.
    const waitForClose = (socket: OBSSocket.OBSSocket): Effect.Effect<string> =>
      socket.events("CurrentProgramSceneChanged").pipe(
        Stream.runDrain,
        Effect.as("connection closed"),
      );

    const reconnectLoop = Effect.gen(function* () {
      let connection = initialConnection;
      while (true) {
        yield* waitForClose(connection.socket);
        if (stopping) return;
        if (activeConnection === connection) activeConnection = undefined;
        yield* Scope.close(connection.scope, Exit.void);
        const pending = yield* Deferred.make<OBSSocket.OBSSocket, never>();
        yield* Ref.set(connectedRef, pending);
        reportStatus("reconnecting", "connection closed");

        while (true) {
          if (stopping) return;
          yield* Effect.sleep(reconnectDelay);
          if (stopping) return;
          const attempt = yield* openConnection().pipe(
            Effect.matchEffect({
              onSuccess: (next) => Effect.succeed({ ok: true as const, connection: next }),
              onFailure: (error) =>
                Effect.succeed({
                  ok: false as const,
                  error: describeError(error, "reconnect failed"),
                }),
            }),
          );
          if (attempt.ok) {
            connection = attempt.connection;
            yield* Deferred.succeed(pending, connection.socket);
            reportStatus("connected");
            break;
          }
          reportStatus("reconnecting", attempt.error);
        }
      }
    });

    // Start synchronously so the close watcher attaches before connect returns
    // to the runner.
    yield* Effect.forkScoped(reconnectLoop, { startImmediately: true });

    const awaitConnection = Effect.gen(function* () {
      const deferred = yield* Ref.get(connectedRef);
      return yield* Deferred.await(deferred);
    });

    const send: OBSSocket.Send = (requestType, requestData) =>
      Effect.gen(function* () {
        const socket = yield* awaitConnection;
        return yield* socket.call(requestType, requestData);
      });

    const events: OBSSocket.OBSSocket["events"] = (event) =>
      Stream.callback<OBSSocket.OBSEventTypes[typeof event]>((queue) =>
        Effect.gen(function* () {
          const subscriber: EventSubscriber = {
            event,
            queue: queue as unknown as Queue.Queue<unknown, Cause.Done>,
          };
          subscribers.add(subscriber);
          if (activeConnection !== undefined) {
            yield* attachSubscriber(subscriber, activeConnection);
          }
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              subscribers.delete(subscriber);
              const fiber = subscriber.fiber;
              subscriber.fiber = undefined;
              subscriber.connection = undefined;
              if (fiber !== undefined) yield* Fiber.interrupt(fiber);
            }),
          );
        }),
      );

    const base = OBSSocket.make(send, events);
    const batch = <const Calls extends ReadonlyArray<OBSSocket.AnyOBSCall>>(
      calls: Calls,
      batchOptions?: OBSSocket.BatchOptions,
    ): Effect.Effect<OBSSocket.BatchResults<Calls>, OBSError> =>
      Effect.gen(function* () {
        const socket = yield* awaitConnection;
        return yield* socket.batch(calls, batchOptions);
      });

    return { ...base, batch };
  });
