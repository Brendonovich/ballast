import { NodeSocketServer } from "@effect/platform-node";
import { Schema } from "effect";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { Socket, SocketServer } from "effect/socket";

export const WebSocketServerConfigSchema = Schema.Struct({
  host: Schema.optional(Schema.String),
  port: Schema.Number,
});

export type WebSocketServerConfig = Schema.Schema.Type<typeof WebSocketServerConfigSchema>;

export const makeWebSocketServer = (
  config: WebSocketServerConfig,
): Effect.Effect<SocketServer.SocketServer["Service"], unknown, Scope.Scope> =>
  NodeSocketServer.makeWebSocket({
    ...(config.host === undefined ? {} : { host: config.host }),
    port: config.port,
  });

/** Plain WebSocket server API with no Ballast requirement. */
export interface WebSocketServerApi {
  readonly server: SocketServer.SocketServer["Service"];
  readonly address: SocketServer.SocketServer["Service"]["address"];
  /** Run a handler for every client accepted by this server. */
  readonly run: <A, E, R>(
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<never, E | SocketServer.SocketServerError, R>;
}

export const webSocketServerApi = (
  service: SocketServer.SocketServer["Service"],
): WebSocketServerApi => ({
  server: service,
  address: service.address,
  run: (handler) => service.run(handler),
});
