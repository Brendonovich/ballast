import { Schema } from "effect";

import { WebhookRelayDelivery } from "./webhooks.ts";

/**
 * The common event envelope for everything the cloud relays to an agent.
 *
 * - `id` is stable across provider retries (for Twitch it is the EventSub
 *   message id), so the agent can drop duplicates.
 * - `topic` is the integration's typed topic key, e.g. `twitch/channel.cheer`.
 * - `connectionId` is the cloud-side connection id (a Twitch account id).
 * - Ordering is per relay stream (one per connection or hook), established by
 *   the stream's monotonically increasing `seq` (see {@link RelayServerMessage}).
 */
export const EventEnvelope = Schema.Struct({
  id: Schema.String,
  integration: Schema.String,
  topic: Schema.String,
  connectionId: Schema.String,
  occurredAt: Schema.Number,
  receivedAt: Schema.Number,
  payload: Schema.Json,
  /** What the relay does with an event that is older than `maxAgeMs`. */
  onStale: Schema.Literals(["drop", "deliver"]),
  /** How fresh an event must be to be delivered while connected, in ms. */
  maxAgeMs: Schema.Number,
});
export type EventEnvelope = typeof EventEnvelope.Type;

export const DEFAULT_MAX_AGE_MS = 60_000;
/** How long the relay keeps events for reconnect, replay and the inspector. */
export const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1_000;
/** Upper bound on retained entries per relay stream; oldest entries are evicted. */
export const DEFAULT_MAX_BUFFERED_EVENTS = 1_000;

export const twitchTopic = (subscriptionType: string) => `twitch/${subscriptionType}`;

export const makeEventEnvelope = (input: {
  readonly id: string;
  readonly integration: string;
  readonly topic: string;
  readonly connectionId: string;
  readonly occurredAt: number;
  readonly receivedAt: number;
  readonly payload: Schema.Json;
  readonly onStale?: EventEnvelope["onStale"];
  readonly maxAgeMs?: number;
}): EventEnvelope => ({
  id: input.id,
  integration: input.integration,
  topic: input.topic,
  connectionId: input.connectionId,
  occurredAt: input.occurredAt,
  receivedAt: input.receivedAt,
  payload: input.payload,
  onStale: input.onStale ?? "drop",
  maxAgeMs: input.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
});

/**
 * A relay stream: the ordered, cursor-replayable log the cloud keeps for one
 * Twitch connection or one generic hook. Streams belong to an account, not to
 * a machine; any client signed in to the account may read them.
 */
export const RelayStreamRef = Schema.Union([
  Schema.TaggedStruct("twitch", { connectionId: Schema.String }),
  Schema.TaggedStruct("hook", { hookId: Schema.String }),
]);
export type RelayStreamRef = typeof RelayStreamRef.Type;

/** WebSocket path for a stream. The cursor goes in the `after` query parameter. */
export const relayStreamPath = (stream: RelayStreamRef): string =>
  stream._tag === "twitch"
    ? "/relay/twitch/" + encodeURIComponent(stream.connectionId)
    : "/relay/hooks/" + encodeURIComponent(stream.hookId);

/** Stable local key for a stream, for example to persist its cursor. */
export const relayStreamKey = (stream: RelayStreamRef): string =>
  stream._tag === "twitch" ? "twitch:" + stream.connectionId : "hook:" + stream.hookId;

/**
 * The messages a relay stream sends to a connected client.
 *
 * A client connects with `?after=<seq>` to resume after the last entry it
 * handled; the stream then replays every retained entry with a larger `seq`
 * before live traffic. Without `after` the client starts live, at `head`.
 * There are no server-side acks: the client persists its own cursor.
 *
 * - `hello.head` is the newest assigned seq (0 when the stream is empty).
 * - `hello.oldest` is the oldest retained seq, or null when nothing is retained.
 * - `hello.gap` is true when entries after the client's cursor were already
 *   evicted (retention or size limit), so the replay is incomplete.
 * - `stale` is set when a replayed entry is older than its `maxAgeMs` and its
 *   policy is `onStale: "deliver"`; `"drop"` entries past `maxAgeMs` are skipped.
 */
export const RelayServerMessage = Schema.Union([
  Schema.TaggedStruct("hello", {
    stream: RelayStreamRef,
    serverTime: Schema.Number,
    head: Schema.Number,
    oldest: Schema.NullOr(Schema.Number),
    gap: Schema.Boolean,
  }),
  Schema.TaggedStruct("event", {
    seq: Schema.Number,
    envelope: EventEnvelope,
    stale: Schema.Boolean,
  }),
  Schema.TaggedStruct("subscription_revoked", {
    connectionId: Schema.String,
    subscriptionType: Schema.String,
    providerSubscriptionId: Schema.String,
    revokedAt: Schema.Number,
  }),
  Schema.TaggedStruct("webhook_delivery", {
    seq: Schema.Number,
    stale: Schema.Boolean,
    delivery: WebhookRelayDelivery,
  }),
  Schema.TaggedStruct("ping", {
    at: Schema.Number,
  }),
]);
export type RelayServerMessage = typeof RelayServerMessage.Type;

/** The messages a client sends to a relay stream over its WebSocket. */
export const RelayClientMessage = Schema.Union([
  Schema.TaggedStruct("pong", {
    at: Schema.Number,
  }),
]);
export type RelayClientMessage = typeof RelayClientMessage.Type;

export const encodeRelayServerMessage = Schema.encodeSync(
  Schema.fromJsonString(RelayServerMessage),
);
export const decodeRelayClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(RelayClientMessage),
);

export const encodeRelayClientMessage = Schema.encodeSync(
  Schema.fromJsonString(RelayClientMessage),
);
