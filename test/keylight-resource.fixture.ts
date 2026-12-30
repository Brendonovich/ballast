import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as KeyLight from "../packages/elgato-keylight/src/index.ts";

export const keylightFixtureState = {
  callDevice: true,
  states: [] as Array<KeyLight.KeyLightState>,
};

export default Ballast.script(function* () {
  const desk = yield* KeyLight.Light("desk-keylight");
  return Effect.gen(function* () {
    const driver = yield* desk.handle;
    if (!keylightFixtureState.callDevice) return;
    const initial = yield* driver.get();
    const updated = yield* desk.set({ on: true, brightness: 40 });
    keylightFixtureState.states.push(initial, updated);
  });
});
