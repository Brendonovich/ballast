import { readFileSync } from "node:fs";
import { NodeSocketServer } from "@effect/platform-node";
import { WebSocketServer } from "ws";
import { FetchHttpClient } from "effect/http";
import { Socket } from "effect/socket";

export function usePlatformCapabilities() {
  const socket = new WebSocket("ws://localhost:4455");
  const otherSocket = new globalThis.WebSocket("ws://localhost:4455");
  // @ts-expect-error WebSocketStream is not declared by the script type library
  const stream = new WebSocketStream("ws://localhost:4455");
  const server = new WebSocketServer({ port: 0 });
  void fetch("http://localhost:8080");
  void globalThis.fetch("http://localhost:8080");
  setTimeout(() => undefined, 100);
  const { fetch: destructuredFetch } = globalThis;
  const httpLayer = FetchHttpClient.layer;
  const socketLayer = Socket.layerWebSocketConstructorGlobal;
  return {
    readFileSync,
    NodeSocketServer,
    socket,
    otherSocket,
    stream,
    server,
    destructuredFetch,
    httpLayer,
    socketLayer,
  };
}
