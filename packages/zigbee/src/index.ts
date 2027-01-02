import {
  makeSubscription,
  resourceDependencyRequirement,
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";
import { Effect, Stream } from "effect";
import type {
  ZigbeeDeviceApi,
  ZigbeeDeviceInfo,
  ZigbeeError,
  ZigbeeEvent,
  ZigbeeNetworkApi,
  ZigbeeSetupResult,
} from "@ballast/effect-zigbee";
import {
  zigbeeDeviceKind,
  zigbeeDeviceResource,
  zigbeeNetworkKind,
  zigbeeNetworkResource,
} from "./resource.ts";

export * from "@ballast/effect-zigbee";
export { zigbeePackage } from "./catalog.ts";
export {
  zigbeeDeviceKind,
  zigbeeDeviceResource,
  zigbeeNetworkKind,
  zigbeeNetworkResource,
  zigbeeResources,
  ZigbeeAdapterSchema,
  ZigbeeDeviceConfigSchema,
  ZigbeeNetworkConfigSchema,
  makeZigbeeNetworkResource,
  type MakeZigbeeNetworkResourceOptions,
  type ZigbeeDeviceConfigType,
  type ZigbeeNetworkConfigType,
} from "./resource.ts";

/** A declared Zigbee coordinator network. Every method is runtime-only; plan only records the resource. */
export interface ZigbeeNetworkHandle {
  readonly id: string;
  readonly name: string;
  readonly kind: typeof zigbeeNetworkKind;
  /** Runtime-only effect that resolves the plain network API without Ballast requirements. */
  readonly handle: Effect.Effect<ZigbeeNetworkApi, never, Runtime>;
  /** Decoded device and network events; requires Runtime. */
  readonly events: Stream.Stream<ZigbeeEvent, never, Runtime>;
  /** List devices currently joined to the coordinator network. */
  readonly devices: () => Effect.Effect<ReadonlyArray<ZigbeeDeviceInfo>, ZigbeeError, Runtime>;
  /** Open the network for joining for the given number of seconds. */
  readonly permitJoin: (seconds: number) => Effect.Effect<void, ZigbeeError, Runtime>;
  /** Run definition setup for all devices, or configure/bind one device by IEEE. */
  readonly configure: (
    ieee?: string,
  ) => Effect.Effect<ReadonlyArray<ZigbeeSetupResult>, ZigbeeError, Runtime>;
}

export interface ZigbeeDeviceHandle {
  readonly id: string;
  readonly name: string;
  readonly kind: typeof zigbeeDeviceKind;
  /** Runtime-only effect that resolves the plain device view without Ballast requirements. */
  readonly handle: Effect.Effect<ZigbeeDeviceApi, never, Runtime>;
  /** Events from the parent network filtered to this device; requires Runtime. */
  readonly events: Stream.Stream<ZigbeeEvent, never, Runtime>;
  /** Latest known device metadata from the parent network; requires Runtime. */
  readonly info: () => Effect.Effect<ZigbeeDeviceInfo | undefined, ZigbeeError, Runtime>;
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
      kind: zigbeeNetworkKind,
      handle: api,
      events: Stream.unwrap(Effect.map(api, (network) => network.events)),
      devices: () => api.pipe(Effect.flatMap((network) => network.devices())),
      permitJoin: (seconds) =>
        api.pipe(Effect.flatMap((network) => network.permitJoin(seconds))),
      configure: (ieee) =>
        api.pipe(Effect.flatMap((network) => network.configure(ieee))),
    };
  });

interface ZigbeeEventSource {
  readonly handle: Effect.Effect<
    { readonly events: Stream.Stream<ZigbeeEvent, never> },
    never,
    Runtime
  >;
}

const subscribeEvents = (
  source: ZigbeeEventSource,
  options: SubscriptionOptions,
): Effect.Effect<EventSubscription<ZigbeeEvent>, never, ScriptHost> =>
  makeSubscription(
    options,
    (publish) =>
      Effect.gen(function* () {
        const api = yield* source.handle;
        yield* Stream.runForEach(api.events, (event) => publish(event));
      }),
    { "ballast.integration": "zigbee" },
  );

const declareDevice = (
  id: string,
  options: { readonly network: ZigbeeNetworkHandle },
): Effect.Effect<ZigbeeDeviceHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: zigbeeDeviceKind, id }, zigbeeDeviceResource);
    yield* host.addRequirement(
      id,
      resourceDependencyRequirement({
        id: options.network.id,
        kind: options.network.kind,
      }),
    );
    const device = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<ZigbeeDeviceApi>(id)),
      ),
    );
    return {
      id,
      name: id,
      kind: zigbeeDeviceKind,
      handle: device,
      events: Stream.unwrap(Effect.map(device, (api) => api.events)),
      info: () => device.pipe(Effect.flatMap((api) => api.info())),
    };
  });

export const Zigbee = {
  /** Declare one Zigbee coordinator network resource; config supplies port/adapter/databaseDirectory. */
  Network: declareNetwork,
  /** Declare a non-owning device view on a network; config supplies the device ieee address. */
  Device: declareDevice,
  Events: {
    /** Subscribe to decoded events from a network or a single device. */
    subscribe: subscribeEvents,
  },
} as const;
