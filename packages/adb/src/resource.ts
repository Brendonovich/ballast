import type { ResourceDefinition } from "@ballast/core";
import { ChildProcessSpawner } from "effect/process";
import {
  AdbUnavailable,
  AdbUnreachable,
  AdbTimeout,
  makeAdbDevice,
  type AdbDriver,
  type AdbSpawner,
  type AdbError,
} from "@ballast/effect-adb";
import { Effect, Option, Schema } from "effect";

export const adbDeviceKind = "adb.device";

export const AdbConfigSchema: Schema.Struct<{
  readonly serial: Schema.String;
  readonly adbPath: Schema.optional<Schema.String>;
  readonly timeoutMs: Schema.optional<Schema.Int>;
  readonly connect: Schema.optional<Schema.Boolean>;
}> = Schema.Struct({
  serial: Schema.String,
  adbPath: Schema.optional(Schema.String),
  timeoutMs: Schema.optional(Schema.Int),
  connect: Schema.optional(Schema.Boolean),
});

export type AdbConfig = Schema.Schema.Type<typeof AdbConfigSchema>;

const validateAdbConfig = (config: AdbConfig): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (config.serial.trim().length === 0 || /\s/.test(config.serial)) {
      return yield* Effect.fail(
        new Error("serial must be a non-empty ADB serial without whitespace"),
      );
    }
    if (config.adbPath !== undefined && config.adbPath.trim().length === 0) {
      return yield* Effect.fail(new Error("adbPath must be non-empty"));
    }
    if (config.timeoutMs !== undefined && config.timeoutMs < 50) {
      return yield* Effect.fail(new Error("timeoutMs must be at least 50"));
    }
  });

const isReachabilityError = (error: AdbError): boolean =>
  error instanceof AdbUnreachable ||
  error instanceof AdbUnavailable ||
  error instanceof AdbTimeout;

export interface MakeAdbDeviceResourceOptions {
  readonly spawner?: AdbSpawner;
}

export const makeAdbDeviceResource = (
  options: MakeAdbDeviceResourceOptions = {},
): ResourceDefinition<AdbConfig, AdbDriver> => ({
  kind: adbDeviceKind,
  config: AdbConfigSchema,
  validate: validateAdbConfig,
  connect: (config, context) =>
    Effect.gen(function* () {
      const makeDriver = (spawner: AdbSpawner) =>
        makeAdbDevice(
          {
            serial: config.serial,
            ...(config.adbPath === undefined ? {} : { adbPath: config.adbPath }),
            ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
            autoConnect: config.connect ?? config.serial.includes(":"),
          },
          { spawner },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      const spawner =
        options.spawner === undefined
          ? yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
          : Option.some(options.spawner);
      if (Option.isNone(spawner)) {
        return yield* Effect.fail(
          new Error("Ballast runtime does not provide ChildProcessSpawner"),
        );
      }
      const driver = yield* makeDriver(spawner.value);

      const markStatus = (
        status: "connected" | "disconnected",
        detail?: string,
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          if (detail === undefined) context.reportStatus(status);
          else context.reportStatus(status, detail);
        });

      const reportFailure = (error: AdbError): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            `ADB device "${context.id}" (${config.serial}) is not available: ${error.message}`,
          );
          yield* markStatus("disconnected", error.message);
        });

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          if (config.connect ?? config.serial.includes(":")) {
            yield* driver.connect();
          }
          const state = yield* driver.getState();
          if (state === "device") {
            yield* markStatus("connected");
          } else {
            yield* Effect.logWarning(
              `ADB device "${context.id}" (${config.serial}) state is ${state}`,
            );
            yield* markStatus("disconnected", `adb state is ${state}`);
          }
        }).pipe(Effect.catch(reportFailure)),
      );

      const wrap = <A>(
        effect: Effect.Effect<A, AdbError>,
      ): Effect.Effect<A, AdbError> =>
        effect.pipe(
          Effect.tap(() => markStatus("connected")),
          Effect.tapError((error) =>
            isReachabilityError(error)
              ? markStatus("disconnected", error.message)
              : Effect.void,
          ),
        );

      return {
        connect: () => wrap(driver.connect()),
        getState: () => wrap(driver.getState()),
        shell: (command: string) => wrap(driver.shell(command)),
        foregroundApp: () => wrap(driver.foregroundApp()),
        mediaSessions: () => wrap(driver.mediaSessions()),
        mediaSession: (selectionOptions?: { readonly packageName?: string }) =>
          wrap(driver.mediaSession(selectionOptions)),
      } satisfies AdbDriver;
    }),
});

export const adbDeviceResource: ResourceDefinition<AdbConfig, AdbDriver> =
  makeAdbDeviceResource();

export const adbResources = [adbDeviceResource] as const;
