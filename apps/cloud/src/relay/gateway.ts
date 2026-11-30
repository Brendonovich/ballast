import { Context, Data, Effect, Layer } from "effect";

import type {
  EventEnvelope,
  RelayServerMessage,
  WebhookRelayDelivery,
} from "@ballast/cloud-protocol";

export class RelayError extends Data.TaggedError("RelayError")<{
  readonly operation: "enqueue" | "notify";
  readonly cause: unknown;
}> {}

/**
 * The relay as seen by the HTTP app. Every method addresses one relay stream
 * by its server-only relay_stream_id; the app resolves that from the
 * connection or hook row before calling.
 */
export interface RelayGatewayService {
  readonly enqueueEvent: (
    streamId: string,
    envelope: EventEnvelope,
  ) => Effect.Effect<void, RelayError>;
  /** A non-buffered message, such as a subscription revocation. */
  readonly notify: (
    streamId: string,
    message: RelayServerMessage,
  ) => Effect.Effect<void, RelayError>;
  readonly enqueueWebhook: (
    streamId: string,
    delivery: WebhookRelayDelivery,
    policy: { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" },
  ) => Effect.Effect<void, RelayError>;
}

export class RelayGateway extends Context.Service<RelayGateway, RelayGatewayService>()(
  "Ballast/RelayGateway",
) {}

/** Used by tests and the local Node harness. */
export const layerMemoryRelayGateway = (handlers: {
  readonly enqueueEvent: (streamId: string, envelope: EventEnvelope) => void;
  readonly notify: (streamId: string, message: RelayServerMessage) => void;
  readonly enqueueWebhook?: (
    streamId: string,
    delivery: WebhookRelayDelivery,
    policy: { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" },
  ) => void;
}) =>
  Layer.succeed(
    RelayGateway,
    RelayGateway.of({
      enqueueEvent: (streamId, envelope) =>
        Effect.sync(() => handlers.enqueueEvent(streamId, envelope)),
      notify: (streamId, message) => Effect.sync(() => handlers.notify(streamId, message)),
      enqueueWebhook: (streamId, delivery, policy) =>
        Effect.sync(() => handlers.enqueueWebhook?.(streamId, delivery, policy)),
    }),
  );
