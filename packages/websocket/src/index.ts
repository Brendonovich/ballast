import { NodeSocketServer } from "@effect/platform-node";
import {
  describePackage,
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
  type PackageDescriptor,
  type ResourceDefinition,
} from "@ballast/core";
import { Effect, Schema } from "effect";
import { Socket, SocketServer } from "effect/socket";

export const webSocketServerKind = "websocket.server";

export const WebSocketServerConfigSchema = Schema.Struct({
  host: Schema.optional(Schema.String),
  port: Schema.Number,
});

export type WebSocketServerConfig = Schema.Schema.Type<typeof WebSocketServerConfigSchema>;

export const webSocketServerResource: ResourceDefinition<
  WebSocketServerConfig,
  SocketServer.SocketServer["Service"]
> = {
  kind: webSocketServerKind,
  config: WebSocketServerConfigSchema,
  connect: (config) =>
    NodeSocketServer.makeWebSocket({
      ...(config.host === undefined ? {} : { host: config.host }),
      port: config.port,
    }),
};

export const webSocketResources = [webSocketServerResource] as const;

/** Plain WebSocket server API with no Ballast requirement. */
export interface WebSocketServerApi {
  readonly server: SocketServer.SocketServer["Service"];
  readonly address: SocketServer.SocketServer["Service"]["address"];
  /** Run a handler for every client accepted by this server. */
  readonly run: <A, E, R>(
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<never, E | SocketServer.SocketServerError, R>;
}

export interface WebSocketServerHandle {
  readonly id: string;
  /** Runtime-only effect that resolves the plain WebSocket server API. */
  readonly handle: Effect.Effect<WebSocketServerApi, never, Runtime>;
  /** Runtime-only effect that obtains the bound Effect SocketServer service. */
  readonly server: Effect.Effect<SocketServer.SocketServer["Service"], never, Runtime>;
  /** Runtime-only effect that obtains the bound socket address. */
  readonly address: Effect.Effect<
    SocketServer.SocketServer["Service"]["address"],
    never,
    Runtime
  >;
  /** Run a handler for every client accepted by this server. */
  readonly run: <A, E, R>(
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<never, E | SocketServer.SocketServerError, R | Runtime>;
}

/** Declare a top-level WebSocket server resource; config supplies host/port. */
export const WebSocketServer = (
  id: string,
): Effect.Effect<WebSocketServerHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: webSocketServerKind, id }, webSocketServerResource);
    const key = resourceRuntimeKey<SocketServer.SocketServer["Service"]>(id);
    const server = Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key)));
    const handle: Effect.Effect<WebSocketServerApi, never, Runtime> = Effect.map(
      server,
      (service) => ({
        server: service,
        address: service.address,
        run: (handler) => service.run(handler),
      }),
    );
    return {
      id,
      handle,
      server,
      address: Effect.map(handle, (api) => api.address),
      run: (handler) => Effect.flatMap(handle, (api) => api.run(handler)),
    };
  });

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/websocket",
  description: "WebSocket server resource plus top-level server declaration helper.",
  resources: webSocketResources,
  exports: ["WebSocketServer"],
};

export const websocketPackage = describePackage(ballastPackage);
