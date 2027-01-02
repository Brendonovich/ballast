import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as LIFX from "@ballast/lifx";

export default Ballast.script(function* () {
  // The socket resource has no config entry. Bulb resources receive it by handle.
  const socket = yield* LIFX.Socket("lights");
  const bedroom = yield* LIFX.Bulb("bedroom", { socket });
  const enderman = yield* LIFX.Bulb("enderman", { socket });

  return Effect.gen(function* () {
    // One device-side fade, not a client stepping loop. A later call supersedes it.
    yield* Effect.all(
      [
        bedroom.set(
          { power: true, color: LIFX.Color.temperature(2400, 35) },
          { transition: "20 seconds" },
        ),
        enderman.set(
          { power: true, color: LIFX.Color.temperature(2700, 25) },
          { transition: "20 seconds" },
        ),
      ],
      { concurrency: "unbounded" },
    );

    const state = yield* bedroom.get();
    yield* Effect.log(`Bedroom is ${state.power ? "on" : "off"} at ${state.color.kelvin}K`);
  });
});
