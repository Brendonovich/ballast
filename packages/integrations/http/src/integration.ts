import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Base64Url from "effect/encoding/Base64Url";
import { ConnectionRequestFailed } from "@ballast/core";
import type {
  DriverInstance,
  DriverStartInput,
  IntegrationDriver,
  ReconcileRecord,
  ServiceDriverHost,
} from "@ballast/integration-sdk";
import type { WebhookDefinition } from "./types.ts";
import { WebhookDriver, webhookLayer } from "./driver/index.ts";
import type { WebhookRuntime } from "./driver/index.ts";
import { WebhookRelayAgentLive } from "./driver/agent-relay.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const numberOf = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isInteger(value) ? value : undefined;
};

const sha256 = (data: Uint8Array): Effect.Effect<Uint8Array> =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digest(Digest.sha256, data);
  }).pipe(Effect.provide(Digest.layerWebCrypto));

const stableHookId = (slot: string): Effect.Effect<string> =>
  sha256(new TextEncoder().encode("ballast-http-webhook:" + slot)).pipe(
    Effect.map((digest) => Base64Url.encode(digest).slice(0, 32)),
  );

/** Read statuses again once the listener has had a moment to bind. */
const awaitStatuses = (runtime: WebhookRuntime, attempts: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    const statuses = yield* runtime.statuses;
    if (statuses.length > 0 || attempts <= 0) return;
    yield* Effect.sleep("50 millis");
    yield* awaitStatuses(runtime, attempts - 1);
  });

const hasWebhook = (input: DriverStartInput): boolean =>
  input.scripts.some((script) =>
    script.manifest.topics.some(
      (topic) =>
        topic.integration === "http" && topic.topic === "http/webhook" && script.slots.includes(topic.slot),
    ),
  );

/** One definition per (connection, project slot) webhook topic. */
const definitionsFor = (
  records: ReadonlyArray<ReconcileRecord>,
): Effect.Effect<ReadonlyArray<WebhookDefinition>, never, never> =>
  Effect.gen(function* () {
    const definitions = new Map<string, WebhookDefinition>();
    for (const record of records) {
      const values = record.values;
      const secret = record.secrets["webhookSecret"];
      for (const script of record.scripts) {
        const topics = script.manifest.topics.filter(
          (topic) =>
            topic.integration === "http" &&
            topic.topic === "http/webhook" &&
            script.slots.includes(topic.slot),
        );
        for (const topic of topics) {
          const definitionKey = record.connectionId + ":" + topic.slot;
          if (definitions.has(definitionKey)) continue;
          const transport = values["webhookTransport"] === "cloud" ? "cloud" : "local";
          const verificationType = values["webhookVerification"];
          const header = values["webhookHeader"];
          const toleranceSeconds = numberOf(values["webhookTolerance"]);
          const verification =
            secret === undefined || secret === "" || header === undefined || header === ""
              ? undefined
              : verificationType === "hmac-sha256"
                ? {
                    type: "hmac-sha256" as const,
                    header,
                    secret,
                    encoding: "hex" as const,
                    ...(values["webhookTimestampHeader"] === undefined
                      ? {}
                      : { timestampHeader: values["webhookTimestampHeader"] }),
                    ...(toleranceSeconds === undefined ? {} : { toleranceSeconds }),
                  }
                : verificationType === "shared-secret"
                  ? { type: "shared-secret" as const, header, secret }
                  : undefined;
          const responseStatus = numberOf(values["webhookResponseStatus"]);
          const response =
            responseStatus === undefined && values["webhookResponseBody"] === undefined
              ? undefined
              : {
                  ...(responseStatus === undefined ? {} : { status: responseStatus }),
                  ...(values["webhookResponseBody"] === undefined
                    ? {}
                    : { body: values["webhookResponseBody"] }),
                };
          const hookId = values["webhookHookId"] ?? (yield* stableHookId(definitionKey));
          const maxAgeMs = numberOf(values["webhookMaxAgeMs"]) ?? topic.maxAgeMs;
          definitions.set(definitionKey, {
            slot: record.connectionId,
            hookId,
            transport,
            ...(verification === undefined ? {} : { verification }),
            ...(response === undefined ? {} : { response }),
            ...(transport === "local"
              ? {
                  local: {
                    host: values["webhookHost"] ?? "127.0.0.1",
                    port: numberOf(values["webhookPort"]) ?? 8787,
                    path: values["webhookPath"] ?? "/hooks/" + topic.slot,
                  },
                }
              : {
                  cloud: {
                    ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
                    onStale: values["webhookOnStale"] === "deliver" ? "deliver" : topic.onStale,
                  },
                }),
          });
        }
      }
    }
    return [...definitions.values()];
  });

interface SharedRuntime {
  readonly key: string;
  readonly scope: Scope.Closeable;
  readonly runtime: WebhookRuntime;
}

/**
 * One listener and relay for the whole service, shared by every http record.
 * Controller-owned: the service only calls `reconcile` with the current
 * records, and the last definition removed stops the listener.
 */
const shared: { current: SharedRuntime | undefined } = { current: undefined };

const reconcile = (
  records: ReadonlyArray<ReconcileRecord>,
  host: ServiceDriverHost,
) =>
  Effect.gen(function* () {
    const definitions = yield* definitionsFor(records);
    const key = JSON.stringify(definitions);
    const current = shared.current;
    if (definitions.length === 0) {
      if (current !== undefined) {
        shared.current = undefined;
        yield* Scope.close(current.scope, Exit.void);
      }
      return;
    }
    // Statuses arrive asynchronously as routes bind, so read them on every
    // pass, not only when the definitions change.
    const publishStatuses = (runtime: WebhookRuntime) =>
      Effect.gen(function* () {
        const statuses = yield* runtime.statuses;
        for (const status of statuses) {
          yield* host.patch(status.slot, {
            status:
              status.status === "error"
                ? "error"
                : status.status === "listening" || status.status === "registered"
                  ? "connected"
                  : "connecting",
            lastError: status.error ?? null,
            detail: status.url ?? status.address ?? status.error ?? null,
            ...(status.status === "listening" || status.status === "registered"
              ? { lastConnectedAt: Date.now() }
              : {}),
          });
        }
      });
    if (current !== undefined && current.key === key) {
      yield* publishStatuses(current.runtime);
      return;
    }
    if (current !== undefined) {
      shared.current = undefined;
      yield* Scope.close(current.scope, Exit.void);
    }
    const scope = yield* Scope.make();
    const relayContext = yield* Layer.build(WebhookRelayAgentLive(host.cloud));
    const driverContext = yield* Layer.build(
      webhookLayer.pipe(Layer.provide(Layer.succeedContext(relayContext))),
    );
    const driver = Context.get(driverContext, WebhookDriver);
    const started = yield* driver.start(definitions).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError((error) => error.reason),
      Effect.exit,
    );
    if (Exit.isFailure(started)) {
      const squashed = Cause.squash(started.cause);
      const reason = squashed instanceof Error ? squashed.message : String(squashed);
      yield* Scope.close(scope, Exit.void);
      yield* host.log("error", "http webhooks failed: " + reason);
      for (const definition of definitions) {
        yield* host.patch(definition.slot, {
          status: "error",
          lastError: reason,
          detail: reason,
        });
      }
      return;
    }
    const runtime = started.value;
    shared.current = { key, scope, runtime };
    yield* Stream.runForEach(runtime.deliveries, (delivery) =>
      Effect.sync(() =>
        host.publish({
          connectionId: delivery.hook,
          slot: delivery.hook,
          topic: "http/webhook",
          payload: delivery,
        }),
      ),
    ).pipe(Effect.forkIn(scope));
    // A listener that binds on an ephemeral port reports its address only
    // once it is bound; wait briefly for the first status set.
    yield* awaitStatuses(runtime, 100);
    yield* publishStatuses(runtime);
    yield* host.log(
      "info",
      "http webhooks started (" + definitions.length + " hook" + (definitions.length === 1 ? "" : "s") + ")",
    );
  }).pipe(
    Effect.catchCause((cause) =>
      host.log("error", "http webhook reconcile failed: " + Cause.pretty(cause)),
    ),
  );

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  http: {
    start: (input, host) =>
      Effect.gen(function* () {
        const active = hasWebhook(input);
        yield* host.patch({
          status: active ? "connecting" : "disconnected",
          detail: active ? "Webhook listener" : null,
          lastError: null,
          grantedScopes: input.requiredScopes,
        });
        const instance: DriverInstance = {
          ready: Effect.void,
          request: (request) =>
            Effect.fail(
              new ConnectionRequestFailed({
                integration: input.integration,
                slot: input.slot,
                connectionId: input.connectionId,
                message: 'No request handler for integration "http" ("' + request + '")',
              }),
            ),
        };
        return instance;
      }),
    reconcile,
    // The shared listener owns reconnects; the service must not retry starts.
    retry: false,
    close: () =>
      Effect.gen(function* () {
        const current = shared.current;
        shared.current = undefined;
        if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
      }),
  },
};
