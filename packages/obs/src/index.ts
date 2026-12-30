import { OBSSocket } from "@sceneify/core";
import { Effect, Layer, Stream } from "effect";
import { obsConnectionKind, obsConnectionResource } from "./resource.ts";
import {
  makeSubscription,
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";
export * from "@ballast/effect-obs";
export { ballastPackage } from "./catalog.ts";

export interface OBSConnection {
  readonly id: string;
  /** Runtime-only effect that resolves the plain Sceneify OBS socket. */
  readonly handle: Effect.Effect<OBSSocket.OBSSocket, never, Runtime>;
  /** Alias of `handle`. Runtime-only effect that obtains this connection's live Sceneify OBS socket. */
  readonly client: Effect.Effect<OBSSocket.OBSSocket, never, Runtime>;
  /** Runtime-only layer that provides this connection's Sceneify OBS socket. */
  readonly layer: Layer.Layer<OBSSocket.OBSSocket, never, Runtime>;
}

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
        handle: client,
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
