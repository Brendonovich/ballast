import type { ResourceDefinition } from "@ballast/core";
import { Effect, Schema } from "effect";
import {
  KeyLightUnreachable,
  makeKeyLightDriver,
  type KeyLightDriver,
  type KeyLightError,
  type KeyLightState,
  type KeyLightTarget,
} from "@ballast/effect-elgato-keylight";

export const keylightLightKind = "keylight.light";

export const KeyLightConfigSchema: Schema.Struct<{
  readonly host: Schema.String;
  readonly fallbackHost: Schema.optional<Schema.String>;
  readonly port: Schema.optional<Schema.Int>;
  readonly timeoutMs: Schema.optional<Schema.Int>;
}> = Schema.Struct({
  host: Schema.String,
  fallbackHost: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Int),
  timeoutMs: Schema.optional(Schema.Int),
});

export type KeyLightConfig = Schema.Schema.Type<typeof KeyLightConfigSchema>;

const validateHost = (
  host: string,
  field: string,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (host.trim().length === 0 || host.trim() !== host) {
      return yield* Effect.fail(new Error(`${field} must be a non-empty hostname or IP address`));
    }
    if (/[\s/]/.test(host) || host.includes("://")) {
      return yield* Effect.fail(
        new Error(`${field} must be a hostname or IP address without a scheme or path`),
      );
    }
  });

const validateKeyLightConfig = (
  config: KeyLightConfig,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    yield* validateHost(config.host, "host");
    if (config.fallbackHost !== undefined) {
      yield* validateHost(config.fallbackHost, "fallbackHost");
    }
    if (config.port !== undefined && (config.port < 1 || config.port > 65535)) {
      return yield* Effect.fail(new Error("port must be between 1 and 65535"));
    }
    if (config.timeoutMs !== undefined && config.timeoutMs < 50) {
      return yield* Effect.fail(new Error("timeoutMs must be at least 50"));
    }
  });

const isReachabilityError = (error: KeyLightError): boolean =>
  error instanceof KeyLightUnreachable;

export const keylightLightResource: ResourceDefinition<
  KeyLightConfig,
  KeyLightDriver
> = {
  kind: keylightLightKind,
  config: KeyLightConfigSchema,
  validate: validateKeyLightConfig,
  connect: (config, context) =>
    Effect.gen(function* () {
      const driver = yield* makeKeyLightDriver({
        host: config.host,
        port: config.port ?? 9123,
        timeoutMs: config.timeoutMs ?? 1500,
        ...(config.fallbackHost === undefined
          ? {}
          : { fallbackHost: config.fallbackHost }),
      });

      const markStatus = (
        status: "connected" | "disconnected",
        detail?: string,
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          if (detail === undefined) context.reportStatus(status);
          else context.reportStatus(status, detail);
        });

      const reportFailure = (error: KeyLightError): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            `Key Light "${context.id}" at ${config.host} is not responding: ${error.message}`,
          );
          yield* markStatus("disconnected", error.message);
        });

      yield* Effect.forkScoped(
        driver.get().pipe(
          Effect.tap(() => markStatus("connected")),
          Effect.catch((error) => reportFailure(error)),
        ),
      );

      const wrap = (
        effect: Effect.Effect<KeyLightState, KeyLightError>,
      ): Effect.Effect<KeyLightState, KeyLightError> =>
        effect.pipe(
          Effect.tap(() => markStatus("connected")),
          Effect.tapError((error) =>
            isReachabilityError(error)
              ? markStatus("disconnected", error.message)
              : Effect.void,
          ),
        );

      return {
        get: () => wrap(driver.get()),
        set: (target: KeyLightTarget) => wrap(driver.set(target)),
      } satisfies KeyLightDriver;
    }),
};
