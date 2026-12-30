import type { ResourceDefinition } from "@ballast/core";
import {
  isResourceDependencyRequirement,
  requireResourceCapability,
} from "@ballast/core";
import { Effect, Schema } from "effect";
import { connectLifxSocket } from "./connection.ts";
import { makeBulbDriver, type LifxBulbDriver } from "./driver.ts";
import { LifxUnavailable } from "./errors.ts";
import type { LifxSocketCapability } from "./socket.ts";
import type { LifxBindOptions } from "./transport.ts";

export const lifxSocketKind = "lifx.socket";
export const lifxBulbKind = "lifx.bulb";

export const LifxSocketConfigSchema: Schema.Struct<{}> = Schema.Struct({});
export type LifxSocketConfig = Schema.Schema.Type<typeof LifxSocketConfigSchema>;

export const LifxBulbConfigSchema: Schema.Struct<{ readonly host: Schema.String; readonly port: Schema.optional<Schema.Int>; readonly timeoutMs: Schema.optional<Schema.Int>; readonly attempts: Schema.optional<Schema.Int>; readonly retryDelayMs: Schema.optional<Schema.Int>; readonly quiesceMs: Schema.optional<Schema.Int>; }> = Schema.Struct({
  host: Schema.String,
  port: Schema.optional(Schema.Int),
  timeoutMs: Schema.optional(Schema.Int),
  attempts: Schema.optional(Schema.Int),
  retryDelayMs: Schema.optional(Schema.Int),
  quiesceMs: Schema.optional(Schema.Int),
});
export type LifxBulbConfig = Schema.Schema.Type<typeof LifxBulbConfigSchema>;

const ipv4Pattern =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const validateBulbConfig = (config: LifxBulbConfig): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (!ipv4Pattern.test(config.host)) {
      return yield* Effect.fail(new Error("host must be an IPv4 address"));
    }
    if (config.port !== undefined && (config.port < 1 || config.port > 65535)) {
      return yield* Effect.fail(new Error("port must be between 1 and 65535"));
    }
    if (config.timeoutMs !== undefined && config.timeoutMs < 50) {
      return yield* Effect.fail(new Error("timeoutMs must be at least 50"));
    }
    if (config.attempts !== undefined && (config.attempts < 1 || config.attempts > 10)) {
      return yield* Effect.fail(new Error("attempts must be between 1 and 10"));
    }
    if (config.retryDelayMs !== undefined && config.retryDelayMs < 0) {
      return yield* Effect.fail(new Error("retryDelayMs must be at least 0"));
    }
    if (config.quiesceMs !== undefined && config.quiesceMs < 0) {
      return yield* Effect.fail(new Error("quiesceMs must be at least 0"));
    }
  });

export const makeLifxSocketResource = (
  options: { readonly bind?: LifxBindOptions } = {},
): ResourceDefinition<LifxSocketConfig, LifxSocketCapability> => ({
  kind: lifxSocketKind,
  config: LifxSocketConfigSchema,
  configOptional: true,
  connect: (_config, context) =>
    connectLifxSocket({
      id: context.id,
      ...(options.bind === undefined ? {} : { bind: options.bind }),
      onStatus: (status, detail) => context.reportStatus(status, detail),
    }),
});

export const lifxSocketResource: ResourceDefinition<{}, LifxSocketCapability> = makeLifxSocketResource();

export const lifxBulbResource: ResourceDefinition<LifxBulbConfig, LifxBulbDriver> = {
  kind: lifxBulbKind,
  config: LifxBulbConfigSchema,
  validate: validateBulbConfig,
  connect: (config, context) =>
    Effect.gen(function* () {
      const dependency = (context.requirements ?? []).find(
        isResourceDependencyRequirement,
      );
      if (dependency === undefined) {
        return yield* Effect.fail(
          new LifxUnavailable({
            reason: `Bulb resource "${context.id}" was not declared with a LIFX socket dependency`,
          }),
        );
      }
      const socket = requireResourceCapability<LifxSocketCapability>(
        context,
        dependency.id,
      );
      const timeoutMs = config.timeoutMs ?? 250;
      const quiesceMs = config.quiesceMs ?? timeoutMs;
      return yield* makeBulbDriver(
        {
          name: context.id,
          host: config.host,
          port: config.port ?? 56700,
          timeoutMs,
          attempts: config.attempts ?? 3,
          retryDelayMs: config.retryDelayMs ?? 40,
          quiesceMs,
        },
        socket,
      );
    }),
};

export const lifxResources = [lifxSocketResource, lifxBulbResource] as const;
