import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { LIFX } from "../packages/lifx/src/index.ts";

export default Ballast.script(function* () {
  const socket = yield* LIFX.Socket("lights");
  const bedroom = yield* LIFX.Bulb("bedroom", { socket });
  const enderman = yield* LIFX.Bulb("enderman", { socket });
  void bedroom;
  void enderman;
  return Effect.void;
});
