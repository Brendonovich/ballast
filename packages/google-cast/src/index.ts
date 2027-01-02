import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { CastDriver } from "@ballast/effect-google-cast";
import { googleCastDeviceKind, googleCastDeviceResource } from "./resource.ts";

export * from "@ballast/effect-google-cast";
export { googleCastPackage } from "./catalog.ts";
export {
  googleCastDeviceKind,
  googleCastDeviceResource,
  googleCastResources,
  GoogleCastConfigSchema,
  makeGoogleCastDeviceResource,
  type GoogleCastConfig,
  type MakeGoogleCastDeviceResourceOptions,
} from "./resource.ts";

/** A declared Google Cast device. Every method is runtime-only; the plan phase only records the resource. */
export interface GoogleCastHandle extends CastDriver<Runtime> {
  readonly id: string;
  readonly name: string;
  /** Runtime-only effect that resolves the plain Google Cast driver without Ballast requirements. */
  readonly handle: Effect.Effect<CastDriver, never, Runtime>;
}

/** Declare a Google Cast device resource; config supplies host, port and timeout. */
export const Device = (
  id: string,
): Effect.Effect<GoogleCastHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: googleCastDeviceKind, id }, googleCastDeviceResource);
    const driver = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<CastDriver>(id)),
      ),
    );
    return {
      id,
      name: id,
      handle: driver,
      getStatus: () => driver.pipe(Effect.flatMap((service) => service.getStatus())),
    };
  });
