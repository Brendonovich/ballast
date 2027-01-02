import {
  Deferred,
  Duration,
  Effect,
  PubSub,
  Queue,
  Ref,
  Semaphore,
  Stream,
} from "effect";
import * as Scope from "effect/Scope";
import { describeZigbeeError, validateZigbeeNetworkConfig } from "./config.ts";
import { createZigbeeController } from "./controller.ts";
import { makeZigbeeMessageDecoder } from "./decode.ts";
import { ZigbeeCommandFailed, ZigbeeUnavailable, type ZigbeeConfigError } from "./errors.ts";
import type {
  ZigbeeConnectionStatus,
  ZigbeeConnectOptions,
  ZigbeeController,
  ZigbeeControllerEventMap,
  ZigbeeDeviceInfo,
  ZigbeeDeviceRecord,
  ZigbeeEvent,
  ZigbeeMessagePayload,
  ZigbeeNetworkApi,
  ZigbeeNetworkConfig,
  ZigbeeSetupResult,
} from "./types.ts";

type QueuedZigbeeEvent =
  | { readonly kind: "message"; readonly message: ZigbeeMessagePayload }
  | { readonly kind: "event"; readonly event: ZigbeeEvent }
  | {
      readonly kind: "setup";
      readonly controller: ZigbeeController;
      readonly device: unknown;
    };

interface StartedController {
  readonly controller: ZigbeeController;
  readonly detach: ReadonlyArray<() => void>;
  readonly disconnect: Deferred.Deferred<void>;
  stopped: boolean;
}

const deviceEventFields = (
  device: ZigbeeDeviceRecord,
): Pick<ZigbeeEvent, "ieee" | "friendlyName" | "modelId" | "manufacturerName"> => {
  const friendlyName = device.meta?.friendlyName;
  return {
    ieee: device.ieeeAddr,
    ...(typeof friendlyName === "string" ? { friendlyName } : {}),
    ...(device.modelID === undefined ? {} : { modelId: device.modelID }),
    ...(device.manufacturerName === undefined
      ? {}
      : { manufacturerName: device.manufacturerName }),
  };
};

const deviceInfo = (
  device: ZigbeeDeviceRecord,
  state: Readonly<Record<string, unknown>> | undefined,
): ZigbeeDeviceInfo => {
  const friendlyName = device.meta?.friendlyName;
  const battery = state?.battery;
  return {
    ieee: device.ieeeAddr,
    ...(device.networkAddress === undefined
      ? {}
      : { networkAddress: device.networkAddress }),
    ...(typeof friendlyName === "string" ? { friendlyName } : {}),
    ...(device.modelID === undefined ? {} : { modelId: device.modelID }),
    ...(device.manufacturerName === undefined
      ? {}
      : { manufacturerName: device.manufacturerName }),
    ...(device.type === undefined ? {} : { type: device.type }),
    ...(device.powerSource === undefined ? {} : { powerSource: device.powerSource }),
    ...(device.softwareBuildID === undefined
      ? {}
      : { softwareBuildId: device.softwareBuildID }),
    ...(device.applicationVersion === undefined
      ? {}
      : { applicationVersion: device.applicationVersion }),
    ...(device.lastSeen === undefined ? {} : { lastSeen: device.lastSeen }),
    ...(typeof battery === "number" ? { battery } : {}),
  };
};

/**
 * Connect to one Zigbee coordinator network. The returned API is available
 * immediately: startup failures are reported through onStatus and retried in
 * the background, and the event stream stays open across coordinator
 * reconnects.
 */
export const connectZigbeeNetwork = (
  config: ZigbeeNetworkConfig,
  options: ZigbeeConnectOptions = {},
): Effect.Effect<ZigbeeNetworkApi, ZigbeeConfigError, Scope.Scope> =>
  Effect.gen(function* () {
    yield* validateZigbeeNetworkConfig(config);

    const pubsub = yield* PubSub.unbounded<ZigbeeEvent>();
    const queue = yield* Queue.unbounded<QueuedZigbeeEvent>();
    const active = yield* Ref.make<StartedController | undefined>(undefined);
    const deviceStates = yield* Ref.make<
      Map<string, Readonly<Record<string, unknown>>>
    >(new Map());
    const reconnectDelay = Duration.millis(config.reconnectDelayMs ?? 3000);
    const decoder = makeZigbeeMessageDecoder();
    const createController = options.createController ?? createZigbeeController;

    const report = (
      status: ZigbeeConnectionStatus,
      detail?: string,
    ): Effect.Effect<void> =>
      Effect.sync(() => {
        options.onStatus?.(status, detail);
      });

    const processQueueItem = (item: QueuedZigbeeEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (item.kind === "setup") {
          if (item.controller.setupDevice !== undefined) {
            const result = yield* Effect.tryPromise({
              try: () =>
                item.controller.setupDevice?.(item.device, { configure: true }) ??
                Promise.resolve({ ieee: "unknown", ok: true, errors: [] }),
              catch: (error) => describeZigbeeError(error),
            }).pipe(
              Effect.match({
                onFailure: (reason): ZigbeeSetupResult => ({
                  ieee: "unknown",
                  ok: false,
                  errors: [reason],
                }),
                onSuccess: (value) => value,
              }),
            );
            if (!result.ok) {
              yield* Effect.logWarning(
                "Zigbee setup " + result.ieee + ": " + result.errors.join("; "),
              );
            }
          }
          return;
        }
        if (item.kind === "event") {
          if (item.event.type === "deviceLeave" && item.event.ieee !== undefined) {
            const ieee = item.event.ieee;
            yield* Ref.update(deviceStates, (map) => {
              if (!map.has(ieee)) return map;
              const next = new Map(map);
              next.delete(ieee);
              return next;
            });
          }
          yield* PubSub.publish(pubsub, item.event).pipe(Effect.asVoid);
          return;
        }
        const message = item.message;
        const decoded = yield* Effect.tryPromise({
          try: () => decoder(message),
          catch: () => ({ data: {} as Readonly<Record<string, unknown>>, action: undefined }),
        }).pipe(
          Effect.catch(() =>
            Effect.succeed({ data: {} as Readonly<Record<string, unknown>>, action: undefined }),
          ),
        );
        const data = decoded.data;
        if (Object.keys(data).length > 0) {
          const ieee = message.device.ieeeAddr;
          yield* Ref.update(deviceStates, (map) => {
            const next = new Map(map);
            const previous = map.get(ieee);
            next.set(ieee, previous === undefined ? data : { ...previous, ...data });
            return next;
          });
        }
        const endpoint = message.endpoint?.ID;
        const event: ZigbeeEvent = {
          type: "message",
          ...deviceEventFields(message.device),
          ...(typeof endpoint === "number" ? { endpoint } : {}),
          cluster: message.cluster,
          messageType: message.type,
          ...(decoded.action === undefined ? {} : { action: decoded.action }),
          ...(Object.keys(data).length === 0 ? {} : { data }),
          ...(message.data === undefined ? {} : { rawData: message.data }),
        };
        yield* PubSub.publish(pubsub, event).pipe(Effect.asVoid);
      });

    const processingGate = yield* Semaphore.make(1);

    yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(queue);
          yield* processingGate.withPermits(1)(processQueueItem(item));
        }
      }),
    );

    const startController = (): Effect.Effect<StartedController | undefined> =>
      Effect.gen(function* () {
        const created = yield* Effect.try({
          try: () => createController(config),
          catch: (error) => describeZigbeeError(error),
        }).pipe(
          Effect.match({
            onFailure: (reason) => ({ ok: false as const, reason }),
            onSuccess: (controller) => ({ ok: true as const, controller }),
          }),
        );
        if (!created.ok) {
          yield* Effect.logWarning(
            `Zigbee coordinator creation failed: ${created.reason}; retrying`,
          );
          return undefined;
        }

        const controller = created.controller;
        const disconnect = Deferred.makeUnsafe<void>();
        const detach: Array<() => void> = [];
        const attach = <K extends keyof ZigbeeControllerEventMap>(
          event: K,
          listener: ZigbeeControllerEventMap[K],
        ): void => {
          controller.on(event, listener);
          detach.push(() => {
            try {
              controller.off(event, listener);
            } catch {
              // Detaching from a closed controller is best effort.
            }
          });
        };

        attach("message", (message) => {
          Queue.offerUnsafe(queue, { kind: "message", message });
        });
        attach("deviceJoined", (payload) => {
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: { type: "deviceJoined", ...deviceEventFields(payload.device) },
          });
        });
        attach("deviceInterview", (payload) => {
          if (payload.status === "successful") {
            Queue.offerUnsafe(queue, {
              kind: "setup",
              controller,
              device: payload.device,
            });
          }
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: {
              type: "deviceInterview",
              status: payload.status,
              ...deviceEventFields(payload.device),
            },
          });
        });
        attach("deviceAnnounce", (payload) => {
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: { type: "deviceAnnounce", ...deviceEventFields(payload.device) },
          });
        });
        attach("deviceLeave", (payload) => {
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: { type: "deviceLeave", ieee: payload.ieeeAddr },
          });
        });
        attach("deviceNetworkAddressChanged", (payload) => {
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: {
              type: "deviceNetworkAddressChanged",
              ...deviceEventFields(payload.device),
            },
          });
        });
        attach("permitJoinChanged", (payload) => {
          Queue.offerUnsafe(queue, {
            kind: "event",
            event: {
              type: "permitJoinChanged",
              permitted: payload.permitted,
              ...(payload.time === undefined ? {} : { timeout: payload.time }),
            },
          });
        });
        attach("adapterDisconnected", () => {
          Deferred.doneUnsafe(disconnect, Effect.void);
        });

        const started = yield* processingGate.withPermits(1)(
          Effect.gen(function* () {
            const result = yield* Effect.tryPromise({
              try: () => controller.start(),
              catch: (error) => describeZigbeeError(error),
            }).pipe(
              Effect.match({
                onFailure: (reason) => ({ ok: false as const, reason }),
                onSuccess: () => ({ ok: true as const }),
              }),
            );
            if (result.ok && controller.setupDevices !== undefined) {
              const setupResults = yield* Effect.tryPromise({
                try: () =>
                  controller.setupDevices?.() ??
                  Promise.resolve([] as ReadonlyArray<ZigbeeSetupResult>),
                catch: (error) => describeZigbeeError(error),
              }).pipe(
                Effect.match({
                  onFailure: (reason): ReadonlyArray<ZigbeeSetupResult> => [
                    { ieee: "unknown", ok: false, errors: [reason] },
                  ],
                  onSuccess: (results) => results,
                }),
              );
              for (const setupResult of setupResults) {
                if (!setupResult.ok) {
                  yield* Effect.logWarning(
                    "Zigbee setup " + setupResult.ieee + ": " + setupResult.errors.join("; "),
                  );
                }
              }
            }
            return result;
          }),
        );
        if (!started.ok) {
          for (const remove of detach) remove();
          yield* Effect.tryPromise({
            try: () => controller.stop(),
            catch: (error) => describeZigbeeError(error),
          }).pipe(Effect.catch(() => Effect.void));
          yield* Effect.logWarning(
            `Zigbee coordinator start failed: ${started.reason}; retrying`,
          );
          return undefined;
        }
        return { controller, detach, disconnect, stopped: false };
      });

    const stopStarted = (started: StartedController): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (started.stopped) return;
        started.stopped = true;
        for (const remove of started.detach) remove();
        yield* Effect.tryPromise({
          try: () => started.controller.stop(),
          catch: (error) => describeZigbeeError(error),
        }).pipe(
          Effect.catch((reason) =>
            Effect.logWarning(`Zigbee coordinator stop failed: ${reason}`),
          ),
        );
      });

    const initial = yield* startController();
    if (initial !== undefined) {
      yield* Ref.set(active, initial);
      yield* report("connected");
    }

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const started = yield* Ref.getAndSet(active, undefined);
        if (started !== undefined) yield* stopStarted(started);
      }),
    );

    const supervisor = Effect.gen(function* () {
      let current = initial;
      if (current === undefined) {
        yield* report("reconnecting", "coordinator not connected");
      }
      while (true) {
        if (current === undefined) {
          yield* Effect.sleep(reconnectDelay);
          const next = yield* startController();
          if (next === undefined) {
            yield* report("reconnecting", "coordinator not connected");
            continue;
          }
          current = next;
          yield* Ref.set(active, next);
          yield* report("connected");
        }
        yield* Deferred.await(current.disconnect);
        const stopped = current;
        current = undefined;
        yield* Ref.set(active, undefined);
        yield* stopStarted(stopped);
        yield* report("reconnecting", "coordinator disconnected");
      }
    });
    yield* Effect.forkScoped(supervisor);

    const requireController = (
      operation: string,
    ): Effect.Effect<ZigbeeController, ZigbeeUnavailable> =>
      Effect.gen(function* () {
        const started = yield* Ref.get(active);
        if (started === undefined) {
          return yield* Effect.fail(
            new ZigbeeUnavailable({
              reason: `coordinator is not connected (${operation})`,
            }),
          );
        }
        return started.controller;
      });

    const devices = (): Effect.Effect<ReadonlyArray<ZigbeeDeviceInfo>, ZigbeeUnavailable | ZigbeeCommandFailed> =>
      Effect.gen(function* () {
        const controller = yield* requireController("list devices");
        const raw = yield* Effect.try({
          try: () => controller.getDevices(),
          catch: (error) =>
            new ZigbeeCommandFailed({
              operation: "list devices",
              reason: describeZigbeeError(error),
            }),
        });
        const states = yield* Ref.get(deviceStates);
        return raw.map((device) =>
          deviceInfo(device, states.get(device.ieeeAddr)),
        );
      });

    const permitJoin = (
      seconds: number,
    ): Effect.Effect<void, ZigbeeUnavailable | ZigbeeCommandFailed> =>
      Effect.gen(function* () {
        if (!Number.isFinite(seconds) || seconds < 0) {
          return yield* Effect.fail(
            new ZigbeeCommandFailed({
              operation: "permit join",
              reason: "seconds must be a non-negative finite number",
            }),
          );
        }
        const controller = yield* requireController("permit join");
        yield* Effect.tryPromise({
          try: () => controller.permitJoin(seconds),
          catch: (error) =>
            new ZigbeeCommandFailed({
              operation: "permit join",
              reason: describeZigbeeError(error),
            }),
        });
      });

    const configure = (
      ieee?: string,
    ): Effect.Effect<
      ReadonlyArray<ZigbeeSetupResult>,
      ZigbeeUnavailable | ZigbeeCommandFailed
    > =>
      Effect.gen(function* () {
        const controller = yield* requireController("configure device");
        if (controller.configureDevice === undefined) {
          return yield* Effect.fail(
            new ZigbeeUnavailable({
              reason: "controller does not support device configuration",
            }),
          );
        }
        const results = yield* Effect.tryPromise({
          try: () => controller.configureDevice?.(ieee) ?? Promise.resolve([]),
          catch: (error) =>
            new ZigbeeCommandFailed({
              operation: "configure device",
              reason: describeZigbeeError(error),
            }),
        });
        for (const result of results) {
          if (!result.ok) {
            yield* Effect.logWarning(
              "Zigbee configure " + result.ieee + ": " + result.errors.join("; "),
            );
          }
        }
        return results;
      });

    return {
      events: Stream.fromPubSub(pubsub),
      devices,
      permitJoin,
      configure,
    } satisfies ZigbeeNetworkApi;
  });
