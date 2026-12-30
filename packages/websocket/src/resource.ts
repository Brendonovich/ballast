import { NodeSocketServer } from "@effect/platform-node";
import type { ResourceDefinition } from "@ballast/core";
import { Schema } from "effect";
import type { SocketServer } from "effect/socket";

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
