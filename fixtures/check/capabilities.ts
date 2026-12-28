import { readFileSync } from "node:fs";

export function usePlatformCapabilities() {
  const socket = new WebSocket("ws://localhost:4455");
  const otherSocket = new globalThis.WebSocket("ws://localhost:4455");
  void fetch("http://localhost:8080");
  void globalThis.fetch("http://localhost:8080");
  setTimeout(() => undefined, 100);
  const { fetch: destructuredFetch } = globalThis;
  return { readFileSync, socket, otherSocket, destructuredFetch };
}
