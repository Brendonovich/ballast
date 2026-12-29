import { describePackage } from "./inspect.ts";

/** Script authoring and runtime surface exported by @ballast/core. */
export const corePackage = describePackage({
  name: "@ballast/core",
  description: "Script authoring, runtime lifecycle, and subscription host API.",
  exports: ["script", "run", "layer", "makeSubscription", "Runtime", "runtimeKey"],
});
