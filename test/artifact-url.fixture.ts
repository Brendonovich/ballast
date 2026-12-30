import * as Ballast from "@ballast/core";
import { Effect } from "effect";

export default Ballast.script(function* () {
  const overlay = yield* Ballast.Artifact("overlay", {
    entry: "./artifacts/overlay.ts",
    transparent: true,
  });
  const ref = yield* Ballast.Artifact("ref", { entry: overlay.url });
  yield* Effect.sync(() => {
    void ref;
  });
  return Effect.void;
});
