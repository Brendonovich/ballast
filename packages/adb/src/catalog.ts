import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { adbDeviceResource } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/adb",
  description: "Android Debug Bridge device access with foreground app and media session queries.",
  resources: [adbDeviceResource],
  exports: ["Device"],
};

export const adbPackage: PackageInfo = describePackage(ballastPackage);
