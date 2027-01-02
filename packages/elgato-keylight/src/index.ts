import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { KeyLightDriver } from "@ballast/effect-elgato-keylight";
import { keylightLightKind, keylightLightResource } from "./resource.ts";

export * from "@ballast/effect-elgato-keylight";
export { keylightPackage } from "./catalog.ts";
export {
  keylightLightKind,
  keylightLightResource,
  KeyLightConfigSchema,
  type KeyLightConfig,
} from "./resource.ts";

/** A declared Key Light. Every method is runtime-only; the plan phase only records the resource. */
export interface KeyLightHandle extends KeyLightDriver<Runtime> {
  readonly id: string;
  readonly name: string;
  /** Runtime-only effect that resolves the plain Key Light driver without Ballast requirements. */
  readonly handle: Effect.Effect<KeyLightDriver, never, Runtime>;
}

/** Declare a single Elgato Key Light resource; config supplies host, port and timeout. */
export const Light = (
  id: string,
): Effect.Effect<KeyLightHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: keylightLightKind, id }, keylightLightResource);
    const driver = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<KeyLightDriver>(id)),
      ),
    );
    return {
      id,
      name: id,
      handle: driver,
      get: () => driver.pipe(Effect.flatMap((service) => service.get())),
      set: (target) =>
        driver.pipe(Effect.flatMap((service) => service.set(target))),
    };
  });
