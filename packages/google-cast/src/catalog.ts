import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { googleCastDeviceResource } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/google-cast",
  description: "Google Cast v2 receiver status queries over local TLS.",
  resources: [googleCastDeviceResource],
  exports: ["Device"],
};

export const googleCastPackage: PackageInfo = describePackage(ballastPackage);
