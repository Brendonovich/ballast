import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { webSocketResources } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/websocket",
  description: "WebSocket server resource plus top-level server declaration helper.",
  resources: webSocketResources,
  exports: ["WebSocketServer"],
};

export const websocketPackage: PackageInfo = describePackage(ballastPackage);
