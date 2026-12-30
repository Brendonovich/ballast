import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { lifxResources } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/lifx",
  description: "LIFX LAN lighting control over UDP with shared sockets and per-bulb ordering.",
  resources: lifxResources,
  exports: ["LIFX", "Color"],
};

export const lifxPackage: PackageInfo = describePackage(ballastPackage);
