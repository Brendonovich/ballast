import type { ResourceDefinition } from "@ballast/core";
import type { SocketServer } from "effect/socket";
import {
  makeWebSocketServer,
  WebSocketServerConfigSchema,
  type WebSocketServerConfig,
} from "@ballast/effect-websocket";

export const webSocketServerKind = "websocket.server";

export const webSocketServerResource: ResourceDefinition<
  WebSocketServerConfig,
  SocketServer.SocketServer["Service"]
> = {
  kind: webSocketServerKind,
  config: WebSocketServerConfigSchema,
  connect: (config) => makeWebSocketServer(config),
};

export const webSocketResources = [webSocketServerResource] as const;
