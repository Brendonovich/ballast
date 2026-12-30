import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Socket } from "effect/socket";

import type { EventSubNotification, EventSubSession } from "./messages.ts";
import {
  decodeNotification,
  decodeWebSocketMessage,
  isWebSocketMessageType,
} from "./messages.ts";
import { EventSubRegistrar, type EventSubSubscriptionError } from "./registrar.ts";
import type { SubscriptionRequest } from "./subscriptions.ts";

export const DEFAULT_EVENTSUB_WEBSOCKET_URL = "wss://eventsub.wss.twitch.tv/ws";

interface EventSubSocketErrorFields {
  readonly reason: string;
  readonly cause?: unknown;
}
const EventSubSocketErrorBase: Schema.Class<EventSubSocketErrorFields, Schema.TaggedStruct<"EventSubSocketError", { readonly reason: Schema.String; readonly cause: Schema.optional<Schema.Unknown>; }>, YieldableError> = Schema.TaggedError<EventSubSocketErrorFields>()(
  "EventSubSocketError",
  { reason: Schema.String, cause: Schema.optional(Schema.Unknown) },
);
export class EventSubSocketError extends EventSubSocketErrorBase {
  override get message(): string {
    return this.reason;
  }
}

export type EventSubConnectionStatus = "connected" | "reconnecting";

export interface EventSubSocketOptions {
  /** Overridable for the Twitch CLI mock server and tests. */
  readonly url?: string;
  /** Notified when a WebSocket session is welcomed or needs to reconnect. */
  readonly onStatus?: (status: EventSubConnectionStatus, detail?: string) => void;
  /** Subscriptions to create on every fresh session. */
  readonly subscriptions?: ReadonlyArray<SubscriptionRequest>;
  /** Defaults to 10 seconds. */
  readonly handshakeTimeout?: Duration.Input;
  /** Added to the welcome message's keepalive timeout. Defaults to 5 seconds. */
  readonly keepaliveGrace?: Duration.Input;
  /** Defaults to 1 second. */
  readonly reconnectDelay?: Duration.Input;
  /** Defaults to 2048 message ids. */
  readonly dedupeCapacity?: number;
}

export interface EventSubSocketService {
  /** Typed notifications, deduplicated by Twitch message id. */
  readonly notifications: Stream.Stream<EventSubNotification>;
  /** The active WebSocket session id, if a session has been welcomed. */
  readonly sessionId: Effect.Effect<string | undefined>;
  /**
   * Add a subscription that is created on the active session, or on the next
   * fresh session if none is active yet. Safe to call at any time.
   */
  readonly subscribe: (request: SubscriptionRequest) => Effect.Effect<void, EventSubSocketError>;
  /**
   * Listen for one subscription's notifications and run the handler for each.
   * Attaches to the notification stream before creating the subscription so
   * no early event is missed; runs until interrupted.
   */
  readonly run: <E, R>(
    request: SubscriptionRequest,
    handler: (notification: EventSubNotification) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | EventSubSocketError, R>;
}

const EventSubSocketBase: Context.ServiceClass<EventSubSocket, "Twitch/EventSubSocket", EventSubSocketService> = Context.Service<EventSubSocket, EventSubSocketService>()(
  "Twitch/EventSubSocket",
);
export class EventSubSocket extends EventSubSocketBase {}

const durationMillis = (input: Duration.Input): number => Duration.toMillis(input);

const requestKey = (request: SubscriptionRequest): string => {
  const condition = Object.keys(request.condition)
    .sort()
    .map((key) => key + "=" + (request.condition[key] ?? ""))
    .join("&");
  return request.type + "|" + request.version + "|" + condition;
};

const conditionMatches = (
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
): boolean => {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => actual[key] === expected[key]);
};

const notificationMatches = (
  notification: EventSubNotification,
  request: SubscriptionRequest,
): boolean =>
  notification.type === request.type &&
  conditionMatches(notification.subscription.condition, request.condition);

interface Dedupe {
  readonly seen: (messageId: string) => Effect.Effect<boolean>;
}

const makeDedupe = (capacity: number): Effect.Effect<Dedupe> =>
  Effect.gen(function* () {
    const state = yield* Ref.make<{
      readonly ids: HashSet.HashSet<string>;
      readonly order: ReadonlyArray<string>;
    }>({ ids: HashSet.empty(), order: [] });

    return {
      seen: (messageId) =>
        Ref.modify(state, (current) => {
          if (HashSet.has(current.ids, messageId)) return [true, current] as const;
          const order = [...current.order, messageId];
          if (order.length <= capacity) {
            return [false, { ids: HashSet.add(current.ids, messageId), order }] as const;
          }
          const [oldest, ...rest] = order;
          return [
            false,
            {
              ids: HashSet.add(
                oldest === undefined ? current.ids : HashSet.remove(current.ids, oldest),
                messageId,
              ),
              order: rest,
            },
          ] as const;
        }),
    };
  });

const reconnectUrlOf = (session: EventSubSession): Effect.Effect<string, EventSubSocketError> =>
  session.reconnect_url === undefined || session.reconnect_url === null
    ? Effect.fail(
        new EventSubSocketError({ reason: "session_reconnect did not include a reconnect URL" }),
      )
    : Effect.succeed(session.reconnect_url);

const socketError = (cause: { readonly message: string }) =>
  new EventSubSocketError({ reason: cause.message, cause });

/**
 * EventSub's WebSocket transport (Twitch's "local" mode: no public webhook).
 *
 * The returned stream reconnects on socket loss, honours keepalive timeouts,
 * follows session_reconnect URLs, and drops duplicate message ids. New
 * subscriptions are created through EventSubRegistrar for every fresh session;
 * reconnects keep the session's existing subscriptions, as Twitch documents.
 * Subscriptions added while a session is active are created on that session.
 */
export const make = (
  options: EventSubSocketOptions,
): Effect.Effect<
  EventSubSocketService,
  never,
  Scope.Scope | Socket.WebSocketConstructor | EventSubRegistrar
> =>
  Effect.gen(function* () {
    const registrar = yield* EventSubRegistrar;
    const pubsub = yield* PubSub.unbounded<EventSubNotification>();
    const sessionId = yield* Ref.make<string | undefined>(undefined);
    const desired = yield* Ref.make<ReadonlyArray<SubscriptionRequest>>(
      options.subscriptions ?? [],
    );
    const created = yield* Ref.make<ReadonlySet<string>>(new Set());
    const gate = yield* Semaphore.make(1);
    const dedupe = yield* makeDedupe(options.dedupeCapacity ?? 2048);
    const handshakeTimeout = options.handshakeTimeout ?? "10 seconds";
    const keepaliveGrace = options.keepaliveGrace ?? "5 seconds";
    const reconnectDelay = options.reconnectDelay ?? "1 second";
    const defaultUrl = options.url ?? DEFAULT_EVENTSUB_WEBSOCKET_URL;

    const createSubscription = (
      activeSessionId: string,
      request: SubscriptionRequest,
    ): Effect.Effect<void, EventSubSocketError> =>
      registrar.create(activeSessionId, request).pipe(
        Effect.mapError(
          (cause: EventSubSubscriptionError) =>
            new EventSubSocketError({
              reason:
                "Failed to create EventSub subscription " +
                request.type +
                ": " +
                cause.message,
              cause,
            }),
        ),
        Effect.tap(() =>
          Ref.update(created, (current) => {
            const next = new Set(current);
            next.add(requestKey(request));
            return next;
          }),
        ),
        Effect.asVoid,
      );

    const processMessage = (
      raw: string,
    ): Effect.Effect<string | undefined, EventSubSocketError> =>
      decodeWebSocketMessage(raw).pipe(
        Effect.mapError(
          (cause) =>
            new EventSubSocketError({
              reason: "Invalid EventSub message: " + cause.message,
              cause,
            }),
        ),
        Effect.flatMap((message): Effect.Effect<string | undefined, EventSubSocketError> => {
          if (isWebSocketMessageType(message, "session_welcome")) {
            return Ref.set(sessionId, message.payload.session.id).pipe(Effect.as(undefined));
          }
          if (isWebSocketMessageType(message, "session_keepalive")) {
            return Effect.succeed(undefined);
          }
          if (isWebSocketMessageType(message, "session_reconnect")) {
            return reconnectUrlOf(message.payload.session);
          }
          if (isWebSocketMessageType(message, "revocation")) {
            return Effect.logWarning("Twitch revoked an EventSub subscription", {
              subscriptionId: message.payload.subscription.id,
              type: message.payload.subscription.type,
              status: message.payload.subscription.status,
            }).pipe(Effect.as(undefined));
          }
          return dedupe.seen(message.metadata.message_id).pipe(
            Effect.flatMap((seen) =>
              seen
                ? Effect.succeed(undefined)
                : decodeNotification(
                    message.payload.subscription.type,
                    message.payload.event,
                    {
                      messageId: message.metadata.message_id,
                      messageTimestamp: message.metadata.message_timestamp,
                      receivedAt: new Date(),
                      subscription: message.payload.subscription,
                    },
                  ).pipe(
                    Effect.matchEffect({
                      onFailure: (cause) =>
                        Effect.logWarning(
                          "Ignoring an EventSub notification that failed to decode",
                          {
                            type: message.payload.subscription.type,
                            error: cause.message,
                          },
                        ).pipe(Effect.as(undefined)),
                      onSuccess: (notification) =>
                        PubSub.publish(pubsub, notification).pipe(Effect.as(undefined)),
                    }),
                  ),
            ),
          );
        }),
      );

    const connectOnce = (
      url: string,
      fresh: boolean,
    ): Effect.Effect<string | undefined, EventSubSocketError, Socket.WebSocketConstructor> =>
      Effect.scoped(
        Effect.gen(function* () {
          const messages: Stream.Stream<
            string,
            Socket.SocketError,
            Socket.WebSocketConstructor
          > = Stream.never.pipe(
            Stream.pipeThroughChannel(Socket.makeWebSocketChannel(url)),
            Stream.decodeText(),
          );
          const pull = yield* Stream.toPull(messages);

          const read = (duration: Duration.Input) =>
            pull.pipe(
              Effect.timeout(duration),
              Effect.catchTag("TimeoutError", () =>
                Effect.fail(
                  new EventSubSocketError({
                    reason: "Timed out waiting for an EventSub WebSocket message",
                  }),
                ),
              ),
              Effect.catchTag("Done", () =>
                Effect.fail(new EventSubSocketError({ reason: "EventSub WebSocket closed" })),
              ),
              Effect.catchTag("SocketError", (cause) => Effect.fail(socketError(cause))),
            );

          const firstBatch = yield* read(handshakeTimeout);
          const firstRaw = firstBatch[0];
          if (firstRaw === undefined) {
            return yield* new EventSubSocketError({
              reason: "EventSub closed before its welcome",
            });
          }
          const first = yield* decodeWebSocketMessage(firstRaw).pipe(
            Effect.mapError(
              (cause) =>
                new EventSubSocketError({
                  reason: "Expected session_welcome: " + cause.message,
                  cause,
                }),
            ),
          );
          if (!isWebSocketMessageType(first, "session_welcome")) {
            return yield* new EventSubSocketError({
              reason: "Expected session_welcome, received " + first.metadata.message_type,
            });
          }

          const session = first.payload.session;
          yield* gate.withPermit(
            Effect.gen(function* () {
              yield* Ref.set(sessionId, session.id);
              if (!fresh) return;
              yield* Ref.set(created, new Set());
              const requests = yield* Ref.get(desired);
              for (const request of requests) {
                yield* createSubscription(session.id, request);
              }
            }),
          );

          yield* Effect.sync(() => options.onStatus?.("connected"));

          const keepalive = Duration.millis(
            (session.keepalive_timeout_seconds ?? 10) * 1000 + durationMillis(keepaliveGrace),
          );

          const remainingFirstBatch = firstBatch.slice(1);
          for (const raw of remainingFirstBatch) {
            const reconnectUrl = yield* processMessage(raw);
            if (reconnectUrl !== undefined) return reconnectUrl;
          }

          while (true) {
            const batch = yield* read(keepalive);
            for (const raw of batch) {
              const reconnectUrl = yield* processMessage(raw);
              if (reconnectUrl !== undefined) return reconnectUrl;
            }
          }
        }),
      );

    const reportStatus = (
      status: EventSubConnectionStatus,
      detail?: string,
    ): Effect.Effect<void> =>
      Effect.sync(() => {
        if (detail === undefined) options.onStatus?.(status);
        else options.onStatus?.(status, detail);
      });

    const loop = Effect.gen(function* () {
      let nextUrl = defaultUrl;
      let fresh = true;
      while (true) {
        const result = yield* connectOnce(nextUrl, fresh).pipe(
          Effect.matchEffect({
            onSuccess: (reconnectUrl) =>
              (reconnectUrl === undefined
                ? Effect.void
                : reportStatus("reconnecting", "session reconnect")
              ).pipe(Effect.as({ _tag: "ended" as const, reconnectUrl })),
            onFailure: (error) =>
              Effect.logWarning("EventSub WebSocket connection ended; reconnecting", {
                reason: error.reason,
              }).pipe(
                Effect.andThen(reportStatus("reconnecting", error.reason)),
                Effect.as({ _tag: "failed" as const, reconnectUrl: undefined }),
              ),
          }),
        );
        if (result._tag === "ended" && result.reconnectUrl !== undefined) {
          nextUrl = result.reconnectUrl;
          fresh = false;
        } else {
          nextUrl = defaultUrl;
          fresh = true;
          yield* Effect.sleep(reconnectDelay);
        }
      }
    });

    yield* loop.pipe(Effect.forkScoped);

    const addSubscription = (
      request: SubscriptionRequest,
    ): Effect.Effect<void, EventSubSocketError> =>
      Effect.gen(function* () {
        const key = requestKey(request);
        yield* Ref.update(desired, (current) => {
          const next = current.filter((existing) => requestKey(existing) !== key);
          next.push(request);
          return next;
        });
        yield* gate.withPermit(
          Effect.gen(function* () {
            const active = yield* Ref.get(sessionId);
            if (active === undefined) return;
            const keys = yield* Ref.get(created);
            if (keys.has(key)) return;
            yield* createSubscription(active, request);
          }),
        );
      });

    return EventSubSocket.of({
      notifications: Stream.fromPubSub(pubsub),
      sessionId: Ref.get(sessionId),
      subscribe: addSubscription,
      run: (request, handler) =>
        Effect.scoped(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(pubsub);
            yield* addSubscription(request);
            while (true) {
              const notification = yield* PubSub.take(subscription);
              if (notificationMatches(notification, request)) {
                yield* handler(notification);
              }
            }
          }),
        ),
    });
  });

/** Layer form for the runtime/agent wiring. */
export const layer = (
  options: EventSubSocketOptions,
): Layer.Layer<EventSubSocket, never, Socket.WebSocketConstructor | EventSubRegistrar> =>
  Layer.effect(EventSubSocket, make(options));
