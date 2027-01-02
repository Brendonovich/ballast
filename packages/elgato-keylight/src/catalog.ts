import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { keylightLightResource } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/elgato-keylight",
  description: "Elgato Key Light local HTTP control in native brightness and temperature units.",
  resources: [keylightLightResource],
  exports: ["Light"],
};

export const keylightPackage: PackageInfo = describePackage(ballastPackage);
