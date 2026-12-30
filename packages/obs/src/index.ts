import { OBSSocket } from "@sceneify/core";
import { Effect, Layer, Schema, Stream } from "effect";
import { connectReconnectingOBS, type ReconnectingOBSConnectionOptions } from "./socket.ts";
import { obsEventNames, obsRequestNames } from "./catalog.ts";
import {
  describePackage,
  resourceRuntimeKey,
  type PackageDescriptor,
  type PackageInfo,
  type ResourceDefinition,
} from "@ballast/core";
import { Runtime } from "@ballast/core";
import {
  makeSubscription,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";

export const obsConnectionKind = "obs.connection";

export const OBSConfigSchema: Schema.Struct<{ readonly url: Schema.String; readonly password: Schema.optional<Schema.String>; }> = Schema.Struct({
  url: Schema.String,
  password: Schema.optional(Schema.String),
});

export type OBSConfig = Schema.Schema.Type<typeof OBSConfigSchema>;

export interface OBSConnection {
  readonly id: string;
  /** Runtime-only effect that obtains this connection's live Sceneify OBS socket. */
  readonly client: Effect.Effect<OBSSocket.OBSSocket, never, Runtime>;
  /** Runtime-only layer that provides this connection's Sceneify OBS socket. */
  readonly layer: Layer.Layer<OBSSocket.OBSSocket, never, Runtime>;
}

export const makeOBSConnectionResource = (
  options?: ReconnectingOBSConnectionOptions,
): ResourceDefinition<OBSConfig, OBSSocket.OBSSocket> => ({
  kind: obsConnectionKind,
  config: OBSConfigSchema,
  connect: (config, context) =>
    connectReconnectingOBS(
      config.password === undefined
        ? { url: config.url }
        : { url: config.url, password: config.password },
      context,
      options,
    ),
});

export const obsConnectionResource: ResourceDefinition<OBSConfig, OBSSocket.OBSSocket> = makeOBSConnectionResource();

export const obsResources = [obsConnectionResource] as const;

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/obs",
  description: "OBS WebSocket connection resource plus OBS event and request names.",
  resources: obsResources,
  subscriptions: obsEventNames.map((name) => ({ name, type: name, scopes: [] })),
  requests: obsRequestNames.map((name) => ({ name, scopes: [] })),
  exports: ["OBS"],
};

export const obsPackage: PackageInfo = describePackage(ballastPackage);

export interface OBSEvent<Type extends keyof OBSSocket.OBSEventTypes> {
  readonly type: Type;
  /** Subscribe to this OBS event with a stable subscription id. */
  readonly subscribe: (
    connection: OBSConnection,
    options: SubscriptionOptions,
  ) => Effect.Effect<EventSubscription<OBSSocket.OBSEventTypes[Type]>, never, ScriptHost>;
}

type OBSEventObjects = {
  readonly [Type in keyof OBSSocket.OBSEventTypes]: OBSEvent<Type>;
};

const makeOBSEvent = <Type extends keyof OBSSocket.OBSEventTypes>(
  type: Type,
): OBSEvent<Type> => ({
  type,
  subscribe: (connection, options) =>
    makeSubscription(
      options,
      (publish) =>
        Effect.gen(function* () {
          const socket = yield* connection.client;
          yield* socket.events(type).pipe(Stream.runForEach(publish));
        }),
      { "ballast.event.type": type, "ballast.integration": "obs" },
    ),
});

const base = {
  /** Declare an OBS connection generically; config is supplied separately and opens no socket during plan. */
  connection: (id: string): Effect.Effect<OBSConnection, never, ScriptHost> =>
    Effect.gen(function* () {
      const host = yield* ScriptHost;
      yield* host.declare({ kind: obsConnectionKind, id }, obsConnectionResource);
      const key = resourceRuntimeKey<OBSSocket.OBSSocket>(id);
      const client = Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key)));
      return {
        id,
        client,
        layer: Layer.effect(OBSSocket.OBSSocket, client),
      };
    }),
};

const eventCache = new Map<string, OBSEvent<keyof OBSSocket.OBSEventTypes>>();

export const OBS: typeof base & OBSEventObjects = new Proxy(base, {
  get(target, property, receiver) {
    if (typeof property !== "string" || property in target) {
      return Reflect.get(target, property, receiver);
    }
    let event = eventCache.get(property);
    if (event === undefined) {
      event = makeOBSEvent(property as keyof OBSSocket.OBSEventTypes);
      eventCache.set(property, event);
    }
    return event;
  },
}) as typeof base & OBSEventObjects;
