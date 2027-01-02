import {
  resourceRuntimeKey,
  Runtime,
  ScriptHost,
} from "@ballast/core";
import { Effect } from "effect";
import type {
  KeyLightDriver,
  KeyLightState,
  KeyLightTarget,
} from "./driver.ts";
import type { KeyLightError } from "./errors.ts";
import { keylightLightKind, keylightLightResource } from "./resource.ts";

export { keylightPackage } from "./catalog.ts";
export type {
  KeyLightDriver,
  KeyLightDriverConfig,
  KeyLightState,
  KeyLightTarget,
} from "./driver.ts";
export {
  KeyLightHttpError,
  KeyLightInvalidRequest,
  KeyLightInvalidResponse,
  KeyLightUnreachable,
  type KeyLightError,
} from "./errors.ts";
export {
  keylightLightKind,
  keylightLightResource,
  KeyLightConfigSchema,
  type KeyLightConfig,
} from "./resource.ts";
export { makeKeyLightDriver } from "./driver.ts";

/** A declared Key Light. Every method is runtime-only; the plan phase only records the resource. */
export interface KeyLightHandle {
  readonly id: string;
  readonly name: string;
  /** Runtime-only effect that resolves the plain Key Light driver without Ballast requirements. */
  readonly handle: Effect.Effect<KeyLightDriver, never, Runtime>;
  readonly get: () => Effect.Effect<KeyLightState, KeyLightError, Runtime>;
  readonly set: (
    target: KeyLightTarget,
  ) => Effect.Effect<KeyLightState, KeyLightError, Runtime>;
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
