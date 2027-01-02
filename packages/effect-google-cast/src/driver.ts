import { Deferred, Duration, Effect, Exit, Option, Ref, Semaphore } from "effect";
import * as Scope from "effect/Scope";
import type { Scope as ScopeService } from "effect/Scope";
import {
  CastInvalidResponse,
  CastProtocolError,
  CastUnreachable,
  type CastError,
} from "./errors.ts";
import {
  connectionNamespace,
  decodeCastFrames,
  encodeCastFrame,
  heartbeatNamespace,
  parseReceiverStatusPayload,
  receiverNamespace,
  type CastMessage,
  type CastReceiverStatus,
} from "./protocol.ts";
import {
  makeNodeTransport,
  type CastTransport,
  type CastTransportFactory,
} from "./transport.ts";

export interface CastDriverConfig {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
}

export interface CastDriver<R = never> {
  /** Query the receiver status from the Cast device using a GET_STATUS request. */
  readonly getStatus: () => Effect.Effect<CastReceiverStatus, CastError, R>;
}

export interface CastDriverOptions {
  readonly createTransport?: CastTransportFactory;
}

interface Connection {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly transport: CastTransport;
  readonly pending: Map<number, Deferred.Deferred<CastMessage, CastError>>;
  readonly failure: Deferred.Deferred<never, CastError>;
}

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left, 0);
  joined.set(right, left.length);
  return joined;
};

const sourceId = "sender-ballast";

/** Plain Google Cast v2 driver. Connections are opened lazily and reused across queries. */
export const makeCastDriver = (
  config: CastDriverConfig,
  options: CastDriverOptions = {},
): Effect.Effect<CastDriver, never, ScopeService> =>
  Effect.gen(function* () {
    const createTransport = options.createTransport ?? makeNodeTransport;
    const parentScope = yield* Scope.Scope;
    const current = yield* Ref.make<Connection | undefined>(undefined);
    const semaphore = yield* Semaphore.make(1);
    let nextConnectionId = 0;
    let nextRequestId = 0;

    const failConnection = (connection: Connection, error: CastError): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const [id, deferred] of connection.pending) {
          connection.pending.delete(id);
          yield* Deferred.fail(deferred, error);
        }
        yield* Deferred.fail(connection.failure, error);
      });

    const dispatch = (connection: Connection, message: CastMessage): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (
          message.namespace === heartbeatNamespace &&
          message.payloadUtf8 !== undefined &&
          message.payloadUtf8.includes("PING")
        ) {
          const pong = encodeCastFrame({
            sourceId,
            destinationId: message.sourceId,
            namespace: heartbeatNamespace,
            payloadType: "string",
            payloadUtf8: JSON.stringify({ type: "PONG" }),
          });
          yield* connection.transport.write(pong).pipe(Effect.catch(() => Effect.void));
          return;
        }
        if (message.payloadType !== "string" || message.payloadUtf8 === undefined) return;
        let requestId: number | undefined;
        try {
          const parsed = JSON.parse(message.payloadUtf8) as { readonly requestId?: unknown };
          if (typeof parsed.requestId === "number") requestId = parsed.requestId;
        } catch {
          return;
        }
        if (requestId === undefined) return;
        const deferred = connection.pending.get(requestId);
        if (deferred === undefined) return;
        connection.pending.delete(requestId);
        yield* Deferred.succeed(deferred, message);
      });

    const openConnection = (): Effect.Effect<Connection, CastUnreachable> =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* Scope.addFinalizer(parentScope, Scope.close(scope, Exit.void));
        const opened = yield* Effect.gen(function* () {
          const transport = yield* createTransport({
            host: config.host,
            port: config.port,
            timeoutMs: config.timeoutMs,
          });
          const pending = new Map<number, Deferred.Deferred<CastMessage, CastError>>();
          const failure = yield* Deferred.make<never, CastError>();
          const connection: Connection = {
            id: nextConnectionId++,
            scope,
            transport,
            pending,
            failure,
          };
          const readerLoop = Effect.gen(function* () {
            let buffer: Uint8Array = new Uint8Array(0);
            while (true) {
              const chunk = yield* transport.read();
              buffer = concatBytes(buffer, chunk);
              const decoded = decodeCastFrames(buffer);
              if (!decoded.ok) {
                return yield* Effect.fail(
                  new CastProtocolError({
                    host: config.host,
                    port: config.port,
                    reason: decoded.reason,
                  }),
                );
              }
              buffer = decoded.value.rest;
              for (const message of decoded.value.messages) {
                yield* dispatch(connection, message);
              }
            }
          }).pipe(
            Effect.catch((error: CastError) => failConnection(connection, error)),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          yield* readerLoop;
          const connectFrame = encodeCastFrame({
            sourceId,
            destinationId: "receiver-0",
            namespace: connectionNamespace,
            payloadType: "string",
            payloadUtf8: JSON.stringify({ type: "CONNECT" }),
          });
          yield* transport.write(connectFrame);
          return connection;
        }).pipe(
          Scope.provide(scope),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
          ),
        );
        return opened;
      });

    const closeConnection = (connection: Connection): Effect.Effect<void> =>
      Scope.close(connection.scope, Exit.void);

    const closeCurrent = (connection?: Connection): Effect.Effect<void> =>
      Effect.gen(function* () {
        const stored = yield* Ref.get(current);
        if (stored === undefined) return;
        if (connection !== undefined && stored.id !== connection.id) return;
        yield* Ref.set(current, undefined);
        yield* closeConnection(stored);
      });

    const ensureConnection = (): Effect.Effect<Connection, CastError> =>
      Effect.gen(function* () {
        const existing = yield* Ref.get(current);
        if (existing !== undefined) {
          const done = yield* Deferred.isDone(existing.failure);
          if (!done) return existing;
          yield* closeCurrent(existing);
        }
        const opened = yield* openConnection();
        yield* Ref.set(current, opened);
        return opened;
      });

    const getStatusInternal = (): Effect.Effect<CastReceiverStatus, CastError> =>
      Effect.gen(function* () {
        const attempt = Effect.gen(function* () {
          const connection = yield* ensureConnection();
          const requestId = nextRequestId;
          nextRequestId += 1;
          const deferred = yield* Deferred.make<CastMessage, CastError>();
          connection.pending.set(requestId, deferred);
          const frame = encodeCastFrame({
            sourceId,
            destinationId: "receiver-0",
            namespace: receiverNamespace,
            payloadType: "string",
            payloadUtf8: JSON.stringify({ type: "GET_STATUS", requestId }),
          });
          const removePending = Effect.sync(() => {
            connection.pending.delete(requestId);
          });
          const response = yield* Effect.gen(function* () {
            yield* connection.transport.write(frame);
            return yield* Deferred.await(deferred);
          }).pipe(Effect.ensuring(removePending));
          return { response, requestId };
        });
        const outcome = yield* attempt.pipe(
          Effect.timeoutOption(Duration.millis(config.timeoutMs)),
          Effect.matchEffect({
            onFailure: (error) =>
              closeCurrent().pipe(Effect.andThen(Effect.fail(error))),
            onSuccess: (option) => {
              if (Option.isNone(option)) {
                return closeCurrent().pipe(
                  Effect.andThen(
                    Effect.fail(
                      new CastUnreachable({
                        host: config.host,
                        port: config.port,
                        operation: "GET_STATUS",
                        reason: `timed out after ${config.timeoutMs}ms`,
                      }),
                    ),
                  ),
                );
              }
              return Effect.succeed(option.value);
            },
          }),
        );
        const { response, requestId } = outcome;
        if (response.payloadType !== "string" || response.payloadUtf8 === undefined) {
          return yield* Effect.fail(
            new CastInvalidResponse({
              host: config.host,
              port: config.port,
              operation: "GET_STATUS",
              reason: "response did not contain a string payload",
            }),
          );
        }
        const parsed = parseReceiverStatusPayload(response.payloadUtf8);
        if (!parsed.ok) {
          return yield* Effect.fail(
            new CastInvalidResponse({
              host: config.host,
              port: config.port,
              operation: "GET_STATUS",
              reason: parsed.reason,
            }),
          );
        }
        if (parsed.value.requestId !== undefined && parsed.value.requestId !== requestId) {
          return yield* Effect.fail(
            new CastInvalidResponse({
              host: config.host,
              port: config.port,
              operation: "GET_STATUS",
              reason: `response requestId ${parsed.value.requestId} does not match ${requestId}`,
            }),
          );
        }
        return parsed.value.status;
      });

    return {
      getStatus: () => semaphore.withPermits(1)(getStatusInternal()),
    } satisfies CastDriver;
  });
