import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  RelayClientMessage,
  encodeRelayServerMessage,
  type EventEnvelope,
  type RelayServerMessage,
  type WebhookRelayDelivery,
} from "@ballast/cloud-protocol";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Clock, Effect, Exit, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  appendEvent,
  appendWebhook,
  emptyRelayLog,
  replayLog,
  type RelayLog,
} from "./state.ts";
import { parseAfter, parseRelayStreamPath } from "./stream.ts";

const storageKey = "relay";
const socketTag = "relay";

export interface RelayStreamShape {
  /** Append an event and broadcast it to every connected socket. */
  readonly enqueueEvent: (envelope: EventEnvelope) => Effect.Effect<void, never, RuntimeContext>;
  /** Append a generic webhook delivery and broadcast it. */
  readonly enqueueWebhook: (
    delivery: WebhookRelayDelivery,
    policy: { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" },
  ) => Effect.Effect<void, never, RuntimeContext>;
  /** Send a non-buffered control message, such as a revocation. */
  readonly notify: (message: RelayServerMessage) => Effect.Effect<void, never, RuntimeContext>;
}

/**
 * One Durable Object per relay stream (one Twitch connection or one hook).
 *
 * The object owns that stream's append-only log and every socket reading it.
 * The Worker has already authenticated the token and checked that the stream
 * belongs to its account before forwarding the upgrade, and the namespace is
 * not publicly routable, so the socket route trusts its caller.
 */
export class Relay extends Cloudflare.DurableObject<Relay, RelayStreamShape>()("Relay") {}

export const RelayLive = Relay.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    return Effect.gen(function* () {
      const load = () =>
        state.storage
          .get<RelayLog>(storageKey)
          .pipe(Effect.map((stored) => stored ?? emptyRelayLog));

      const save = (log: RelayLog) => state.storage.put(storageKey, log);

      const broadcast = (message: RelayServerMessage) =>
        Effect.gen(function* () {
          const encoded = encodeRelayServerMessage(message);
          for (const socket of yield* state.getWebSockets(socketTag)) {
            const sent = yield* Effect.exit(socket.send(encoded));
            if (Exit.isFailure(sent))
              yield* socket.close(1011, "Relay send failed").pipe(Effect.ignore);
          }
        });

      return {
        enqueueEvent: (envelope: EventEnvelope) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const next = appendEvent(yield* load(), envelope, now);
            if (next.result.duplicate || next.result.seq === null) return;
            yield* save(next.log);
            yield* broadcast({
              _tag: "event",
              seq: next.result.seq,
              envelope,
              stale: false,
            });
          }),

        enqueueWebhook: (
          delivery: WebhookRelayDelivery,
          policy: { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" },
        ) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const next = appendWebhook(yield* load(), delivery, policy, now);
            if (next.result.seq === null) return;
            yield* save(next.log);
            yield* broadcast({
              _tag: "webhook_delivery",
              seq: next.result.seq,
              stale: false,
              delivery,
            });
          }),

        notify: (message: RelayServerMessage) => broadcast(message),

        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://relay");
          if ((request.headers["upgrade"] ?? "").toLowerCase() !== "websocket")
            return HttpServerResponse.text("Upgrade required", { status: 426 });
          const stream = parseRelayStreamPath(url.pathname);
          if (stream === undefined)
            return HttpServerResponse.text("Missing relay stream", { status: 400 });

          const [response, server] = yield* Cloudflare.upgrade({ tags: [socketTag] });
          const now = yield* Clock.currentTimeMillis;
          const replay = replayLog(yield* load(), stream, parseAfter(url), now);
          yield* save(replay.log);
          yield* server.send(encodeRelayServerMessage(replay.hello));
          for (const message of replay.messages)
            yield* server.send(encodeRelayServerMessage(message));

          return response;
        }),

        webSocketMessage: (socket: Cloudflare.WebSocket, message: string | ArrayBuffer) => {
          if (typeof message !== "string") return socket.close(1003, "Invalid relay message");
          try {
            // pong is the only client frame; there are no acks to record.
            Schema.decodeUnknownSync(Schema.fromJsonString(RelayClientMessage))(message);
          } catch {
            return socket.close(1003, "Invalid relay message");
          }
          return Effect.void;
        },
      };
    });
  }),
);
