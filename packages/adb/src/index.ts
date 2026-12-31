import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { AdbDriver } from "@ballast/effect-adb";
import { adbDeviceKind, adbDeviceResource } from "./resource.ts";

export * from "@ballast/effect-adb";
export { adbPackage } from "./catalog.ts";
export {
  adbDeviceKind,
  adbDeviceResource,
  adbResources,
  AdbConfigSchema,
  makeAdbDeviceResource,
  type AdbConfig,
  type MakeAdbDeviceResourceOptions,
} from "./resource.ts";

/** A declared ADB device. Every method is runtime-only; the plan phase only records the resource. */
export interface AdbDeviceHandle extends AdbDriver<Runtime> {
  readonly id: string;
  readonly name: string;
  /** Runtime-only effect that resolves the plain ADB driver without Ballast requirements. */
  readonly handle: Effect.Effect<AdbDriver, never, Runtime>;
}

/** Declare an ADB device resource; config supplies the serial, adb path and timeout. */
export const Device = (
  id: string,
): Effect.Effect<AdbDeviceHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: adbDeviceKind, id }, adbDeviceResource);
    const driver = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<AdbDriver>(id)),
      ),
    );
    return {
      id,
      name: id,
      handle: driver,
      connect: () => driver.pipe(Effect.flatMap((service) => service.connect())),
      getState: () => driver.pipe(Effect.flatMap((service) => service.getState())),
      shell: (command) => driver.pipe(Effect.flatMap((service) => service.shell(command))),
      foregroundApp: () =>
        driver.pipe(Effect.flatMap((service) => service.foregroundApp())),
      mediaSessions: () =>
        driver.pipe(Effect.flatMap((service) => service.mediaSessions())),
      mediaSession: (options) =>
        driver.pipe(Effect.flatMap((service) => service.mediaSession(options))),
    };
  });
