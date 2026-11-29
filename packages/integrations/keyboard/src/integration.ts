import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import type { PermissionStatus } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type {
  DriverInstance,
  DriverRunningScript,
  IntegrationDriver,
  ReconcileRecord,
  ServiceDriverHost,
} from "@ballast/integration-sdk";
import { INTEGRATION, LOCAL_SLOT } from "./constants.ts";
import { Driver as KeyboardDriver, layer as keyboardLayer } from "./driver/index.ts";
import type { DriverTopic } from "./driver/driver.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

interface SharedKeyboard {
  readonly key: string;
  readonly scope: Scope.Closeable;
  readonly instance: DriverInstance;
}

/**
 * One hook for the whole service. Keyboard has no connection records, so the
 * service calls `reconcile` with the running scripts instead. The last script
 * that subscribes (or asks for synthetic key output) starts the hook; when
 * none remain it stops.
 */
let shared: SharedKeyboard | undefined;

const topicsFromScripts = (
  scripts: ReadonlyArray<DriverRunningScript>,
): ReadonlyArray<DriverTopic> => {
  const byKey = new Map<string, DriverTopic>();
  for (const script of scripts) {
    for (const topic of script.manifest.topics) {
      if (topic.integration !== INTEGRATION) continue;
      const entry: DriverTopic = {
        topic: topic.topic,
        ...(topic.condition === undefined ? {} : { condition: topic.condition }),
      };
      byKey.set(topic.topic + "\u0000" + JSON.stringify(entry.condition ?? null), entry);
    }
  }
  return [...byKey.values()];
};

const usesRequests = (scripts: ReadonlyArray<DriverRunningScript>): boolean =>
  scripts.some((script) =>
    script.manifest.requests.some((request) => request.integration === INTEGRATION),
  );

const start = (
  topics: ReadonlyArray<DriverTopic>,
  permission: PermissionStatus | undefined,
  host: ServiceDriverHost,
): Effect.Effect<
  { readonly scope: Scope.Closeable; readonly instance: DriverInstance } | undefined
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const built = yield* Layer.buildWithScope(keyboardLayer, scope);
    const driver = Context.get(built, KeyboardDriver);
    const connected = yield* driver
      .connect({
        slot: LOCAL_SLOT,
        topics,
        ...(permission === undefined ? {} : { permission }),
      })
      .pipe(Effect.exit);

    if (Exit.isFailure(connected)) {
      const failure = Cause.squash(connected.cause);
      const message = failure instanceof Error ? failure.message : String(failure);
      const status = yield* driver.status;
      const hint = "hint" in status && status.hint !== undefined ? " " + status.hint : "";
      yield* Scope.close(scope, Exit.void);
      yield* host.log("error", "keyboard hook failed: " + message + hint);
      return undefined;
    }

    yield* driver.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() =>
          host.publish({
            integration: INTEGRATION,
            slot: LOCAL_SLOT,
            topic: event.topic,
            payload: event.payload,
            key: event.key,
          }),
        ),
      ),
      Effect.forkIn(scope),
    );

    const instance: DriverInstance = {
      ready: Effect.void,
      request: (request, requestInput) =>
        driver.request(request, requestInput).pipe(
          Effect.mapError((error) =>
            connectionRequestError({
              integration: INTEGRATION,
              slot: LOCAL_SLOT,
              connectionId: INTEGRATION + "/" + LOCAL_SLOT,
              message: error.message,
            }),
          ),
        ),
      optionValues: (source) =>
        driver.options(source).pipe(
          Effect.mapError((error) => agentError("upstream", error.message)),
        ),
    };
    const status = yield* driver.status;
    if (status.state === "listening" && status.hint !== undefined) {
      yield* host.log("warn", "keyboard hook: " + status.hint);
    }
    const detail =
      topics.length === 0
        ? "keyboard hook listening for requests"
        : "keyboard hook listening (" +
          topics.length +
          " topic" +
          (topics.length === 1 ? "" : "s") +
          ")";
    yield* host.log("info", detail);
    return { scope, instance };
  });

const reconcile = (
  _records: ReadonlyArray<ReconcileRecord>,
  host: ServiceDriverHost,
): Effect.Effect<DriverInstance | undefined> =>
  Effect.gen(function* () {
    const scripts = yield* host.runningScripts;
    const topics = topicsFromScripts(scripts);
    const needed = topics.length > 0 || usesRequests(scripts);
    const permission = (yield* host.permissions)["accessibility"];
    const key = JSON.stringify({ needed, topics, permission: permission ?? null });
    const current = shared;

    if (!needed) {
      if (current !== undefined) {
        shared = undefined;
        yield* Scope.close(current.scope, Exit.void);
      }
      return undefined;
    }
    if (current !== undefined && current.key === key) return current.instance;
    if (current !== undefined) {
      shared = undefined;
      yield* Scope.close(current.scope, Exit.void);
    }

    const started = yield* start(topics, permission, host);
    if (started === undefined) return undefined;
    shared = { key, ...started };
    return started.instance;
  }).pipe(
    Effect.catchCause((cause) =>
      host
        .log("error", "keyboard reconcile failed: " + Cause.pretty(cause))
        .pipe(Effect.as(undefined)),
    ),
  );

const close = (): Effect.Effect<void> =>
  Effect.gen(function* () {
    const current = shared;
    shared = undefined;
    if (current !== undefined) yield* Scope.close(current.scope, Exit.void);
  });

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  keyboard: { reconcile, close, retry: false },
};
