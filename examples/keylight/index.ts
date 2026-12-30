import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as KeyLight from "@ballast/elgato-keylight";

export default Ballast.script(function* () {
  const desk = yield* KeyLight.Light("desk-keylight");

  return Effect.gen(function* () {
    const state = yield* desk.get();
    yield* Effect.log(
      `Key Light is ${state.on ? "on" : "off"} at ${state.brightness}% (${state.temperature} mireds)`,
    );
    yield* desk.set({ on: true, brightness: 40, temperature: 250 });
  });
});
