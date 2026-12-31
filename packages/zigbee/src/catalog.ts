import {
  describePackage,
  type PackageDescriptor,
  type PackageInfo,
} from "@ballast/core";
import { zigbeeResources } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/zigbee",
  description:
    "Zigbee coordinator networks with adapter autodetection, decoded device events, device views and permit-join.",
  resources: zigbeeResources,
  subscriptions: [{ name: "Events", type: "zigbee.event", scopes: [] }],
  exports: ["Zigbee"],
};

export const zigbeePackage: PackageInfo = describePackage(ballastPackage);
