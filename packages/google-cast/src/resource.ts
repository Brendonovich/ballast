import type { ResourceDefinition } from "@ballast/core";
import { Effect, Schema } from "effect";
import {
  makeCastDriver,
  type CastDriver,
  type CastError,
  type CastTransportFactory,
} from "@ballast/effect-google-cast";

export const googleCastDeviceKind = "google-cast.device";

export const GoogleCastConfigSchema: Schema.Struct<{
  readonly host: Schema.String;
  readonly port: Schema.optional<Schema.Int>;
  readonly timeoutMs: Schema.optional<Schema.Int>;
}> = Schema.Struct({
  host: Schema.String,
  port: Schema.optional(Schema.Int),
  timeoutMs: Schema.optional(Schema.Int),
});

export type GoogleCastConfig = Schema.Schema.Type<typeof GoogleCastConfigSchema>;

const validateHost = (host: string): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (host.trim().length === 0 || host.trim() !== host) {
      return yield* Effect.fail(new Error("host must be a non-empty hostname or IP address"));
    }
    if (/[\s/]/.test(host) || host.includes("://")) {
      return yield* Effect.fail(
        new Error("host must be a hostname or IP address without a scheme or path"),
      );
    }
  });

const validateGoogleCastConfig = (
  config: GoogleCastConfig,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    yield* validateHost(config.host);
    if (config.port !== undefined && (config.port < 1 || config.port > 65535)) {
      return yield* Effect.fail(new Error("port must be between 1 and 65535"));
    }
    if (config.timeoutMs !== undefined && config.timeoutMs < 50) {
      return yield* Effect.fail(new Error("timeoutMs must be at least 50"));
    }
  });

export interface MakeGoogleCastDeviceResourceOptions {
  readonly createTransport?: CastTransportFactory;
}

export const makeGoogleCastDeviceResource = (
  options: MakeGoogleCastDeviceResourceOptions = {},
): ResourceDefinition<GoogleCastConfig, CastDriver> => ({
  kind: googleCastDeviceKind,
  config: GoogleCastConfigSchema,
  validate: validateGoogleCastConfig,
  connect: (config, context) =>
    Effect.gen(function* () {
      const driver = yield* makeCastDriver(
        {
          host: config.host,
          port: config.port ?? 8009,
          timeoutMs: config.timeoutMs ?? 3000,
        },
        options.createTransport === undefined
          ? {}
          : { createTransport: options.createTransport },
      );

      const markStatus = (
        status: "connected" | "disconnected",
        detail?: string,
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          if (detail === undefined) context.reportStatus(status);
          else context.reportStatus(status, detail);
        });

      const reportFailure = (error: CastError): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            `Google Cast device "${context.id}" at ${config.host}:${config.port ?? 8009} is not responding: ${error.message}`,
          );
          yield* markStatus("disconnected", error.message);
        });

      yield* Effect.forkScoped(
        driver.getStatus().pipe(
          Effect.tap(() => markStatus("connected")),
          Effect.catch((error) => reportFailure(error)),
        ),
      );

      const wrap = <A>(
        effect: Effect.Effect<A, CastError>,
      ): Effect.Effect<A, CastError> =>
        effect.pipe(
          Effect.tap(() => markStatus("connected")),
          Effect.tapError((error) => markStatus("disconnected", error.message)),
        );

      return {
        getStatus: () => wrap(driver.getStatus()),
      } satisfies CastDriver;
    }),
});

export const googleCastDeviceResource: ResourceDefinition<GoogleCastConfig, CastDriver> =
  makeGoogleCastDeviceResource();

export const googleCastResources = [googleCastDeviceResource] as const;
