import { describePackage, type PackageDescriptor, type PackageInfo } from "./inspect.ts";

/** Script authoring and runtime surface exported by @ballast/core. */
export const ballastPackage: PackageDescriptor = {
  name: "@ballast/core",
  description: "Script authoring, runtime lifecycle, and subscription host API.",
  exports: ["script", "makeSubscription", "Runtime", "runtimeKey"],
};

export const corePackage: PackageInfo = describePackage(ballastPackage);
