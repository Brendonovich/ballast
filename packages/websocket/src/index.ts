import { NodeSocketServer } from "@effect/platform-node";
import {
  describePackage,
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
  type PackageDescriptor,
  type PackageInfo,
  type ResourceDefinition,
} from "@ballast/core";
import { Effect, Schema } from "effect";
import { Socket, SocketServer } from "effect/socket";

export const webSocketServerKind = "websocket.server";

export const WebSocketServerConfigSchema: Schema.Struct<{ readonly host: Schema.optional<Schema.String>; readonly port: Schema.Number; }> = Schema.Struct({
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

export interface WebSocketServerHandle {
  readonly id: string;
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
    return {
      id,
      server,
      address: Effect.map(server, (service) => service.address),
      run: (handler) => Effect.flatMap(server, (service) => service.run(handler)),
    };
  });

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/websocket",
  description: "WebSocket server resource plus top-level server declaration helper.",
  resources: webSocketResources,
  exports: ["WebSocketServer"],
};

export const websocketPackage: PackageInfo = describePackage(ballastPackage);
