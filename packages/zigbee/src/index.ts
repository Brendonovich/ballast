import {
  makeSubscription,
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";
import { Effect, Stream } from "effect";
import type {
  ZigbeeDeviceInfo,
  ZigbeeError,
  ZigbeeEvent,
  ZigbeeNetworkApi,
} from "@ballast/effect-zigbee";
import {
  zigbeeNetworkKind,
  zigbeeNetworkResource,
} from "./resource.ts";

export * from "@ballast/effect-zigbee";
export { zigbeePackage } from "./catalog.ts";
export {
  zigbeeNetworkKind,
  zigbeeNetworkResource,
  zigbeeResources,
  ZigbeeAdapterSchema,
  ZigbeeNetworkConfigSchema,
  makeZigbeeNetworkResource,
  type MakeZigbeeNetworkResourceOptions,
  type ZigbeeNetworkConfigType,
} from "./resource.ts";

/** A declared Zigbee coordinator network. Every method is runtime-only; plan only records the resource. */
export interface ZigbeeNetworkHandle {
  readonly id: string;
  readonly name: string;
  /** Runtime-only effect that resolves the plain network API without Ballast requirements. */
  readonly handle: Effect.Effect<ZigbeeNetworkApi, never, Runtime>;
  /** Decoded device and network events; requires Runtime. */
  readonly events: Stream.Stream<ZigbeeEvent, never, Runtime>;
  /** List devices currently joined to the coordinator network. */
  readonly devices: () => Effect.Effect<ReadonlyArray<ZigbeeDeviceInfo>, ZigbeeError, Runtime>;
  /** Open the network for joining for the given number of seconds. */
  readonly permitJoin: (seconds: number) => Effect.Effect<void, ZigbeeError, Runtime>;
}

const declareNetwork = (
  id: string,
): Effect.Effect<ZigbeeNetworkHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: zigbeeNetworkKind, id }, zigbeeNetworkResource);
    const api = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<ZigbeeNetworkApi>(id)),
      ),
    );
    return {
      id,
      name: id,
      handle: api,
      events: Stream.unwrap(Effect.map(api, (network) => network.events)),
      devices: () => api.pipe(Effect.flatMap((network) => network.devices())),
      permitJoin: (seconds) =>
        api.pipe(Effect.flatMap((network) => network.permitJoin(seconds))),
    };
  });

const subscribeEvents = (
  network: ZigbeeNetworkHandle,
  options: SubscriptionOptions,
): Effect.Effect<EventSubscription<ZigbeeEvent>, never, ScriptHost> =>
  makeSubscription(
    options,
    (publish) =>
      Effect.gen(function* () {
        const api = yield* network.handle;
        yield* Stream.runForEach(api.events, (event) => publish(event));
      }),
    { "ballast.integration": "zigbee" },
  );

export const Zigbee = {
  /** Declare one Zigbee coordinator network resource; config supplies port/adapter/databaseDirectory. */
  Network: declareNetwork,
  Events: {
    /** Subscribe to decoded events from every device on this coordinator network. */
    subscribe: subscribeEvents,
  },
} as const;
