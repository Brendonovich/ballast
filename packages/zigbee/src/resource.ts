import {
  isResourceDependencyRequirement,
  requireResourceCapability,
  type ResourceDefinition,
} from "@ballast/core";
import { Effect, Schema } from "effect";
import {
  connectZigbeeNetwork,
  isValidZigbeeIeee,
  makeZigbeeDevice,
  validateZigbeeNetworkConfig,
  ZigbeeUnavailable,
  type ZigbeeConnectOptions,
  type ZigbeeDeviceApi,
  type ZigbeeNetworkApi,
  type ZigbeeNetworkConfig,
} from "@ballast/effect-zigbee";

export const zigbeeNetworkKind = "zigbee.network";

export const ZigbeeAdapterSchema: Schema.Literals<
  readonly ["deconz", "ember", "zstack", "zboss", "zigate", "ezsp", "zoh"]
> = Schema.Literals(["deconz", "ember", "zstack", "zboss", "zigate", "ezsp", "zoh"]);

export const ZigbeeNetworkConfigSchema: Schema.Struct<{
  readonly port: Schema.optional<Schema.String>;
  readonly adapter: Schema.optional<
    Schema.Literals<
      readonly ["deconz", "ember", "zstack", "zboss", "zigate", "ezsp", "zoh"]
    >
  >;
  readonly databaseDirectory: Schema.optional<Schema.String>;
  readonly baudRate: Schema.optional<Schema.Int>;
  readonly rtscts: Schema.optional<Schema.Boolean>;
  readonly channel: Schema.optional<Schema.Int>;
  readonly panId: Schema.optional<Schema.Int>;
  readonly extendedPanId: Schema.optional<Schema.$Array<Schema.Int>>;
  readonly networkKey: Schema.optional<Schema.$Array<Schema.Int>>;
  readonly networkKeyDistribute: Schema.optional<Schema.Boolean>;
  readonly disableLed: Schema.optional<Schema.Boolean>;
  readonly transmitPower: Schema.optional<Schema.Int>;
  readonly reconnectDelayMs: Schema.optional<Schema.Int>;
}> = Schema.Struct({
  port: Schema.optional(Schema.String),
  adapter: Schema.optional(ZigbeeAdapterSchema),
  databaseDirectory: Schema.optional(Schema.String),
  baudRate: Schema.optional(Schema.Int),
  rtscts: Schema.optional(Schema.Boolean),
  channel: Schema.optional(Schema.Int),
  panId: Schema.optional(Schema.Int),
  extendedPanId: Schema.optional(Schema.Array(Schema.Int)),
  networkKey: Schema.optional(Schema.Array(Schema.Int)),
  networkKeyDistribute: Schema.optional(Schema.Boolean),
  disableLed: Schema.optional(Schema.Boolean),
  transmitPower: Schema.optional(Schema.Int),
  reconnectDelayMs: Schema.optional(Schema.Int),
});

export type ZigbeeNetworkConfigType = Schema.Schema.Type<
  typeof ZigbeeNetworkConfigSchema
>;

export const zigbeeDeviceKind = "zigbee.device";

export const ZigbeeDeviceConfigSchema: Schema.Struct<{
  readonly ieee: Schema.String;
}> = Schema.Struct({
  ieee: Schema.String,
});

export type ZigbeeDeviceConfigType = Schema.Schema.Type<
  typeof ZigbeeDeviceConfigSchema
>;

const validateZigbeeDeviceConfig = (
  config: ZigbeeDeviceConfigType,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (!isValidZigbeeIeee(config.ieee)) {
      return yield* Effect.fail(
        new Error("ieee must be a 16-digit hex address prefixed with 0x"),
      );
    }
  });

export const zigbeeDeviceResource: ResourceDefinition<
  ZigbeeDeviceConfigType,
  ZigbeeDeviceApi
> = {
  kind: zigbeeDeviceKind,
  config: ZigbeeDeviceConfigSchema,
  validate: validateZigbeeDeviceConfig,
  connect: (config, context) =>
    Effect.gen(function* () {
      const dependency = (context.requirements ?? []).find(
        isResourceDependencyRequirement,
      );
      if (dependency === undefined) {
        return yield* Effect.fail(
          new ZigbeeUnavailable({
            reason: `Device resource "${context.id}" was not declared with a Zigbee network dependency`,
          }),
        );
      }
      const network = requireResourceCapability<ZigbeeNetworkApi>(
        context,
        dependency.id,
      );
      return makeZigbeeDevice(network, config.ieee);
    }),
};

export interface MakeZigbeeNetworkResourceOptions {
  readonly createController?: ZigbeeConnectOptions["createController"];
}

export const makeZigbeeNetworkResource = (
  options: MakeZigbeeNetworkResourceOptions = {},
): ResourceDefinition<ZigbeeNetworkConfigType, ZigbeeNetworkApi> => ({
  kind: zigbeeNetworkKind,
  config: ZigbeeNetworkConfigSchema,
  validate: (config) => {
    const input: ZigbeeNetworkConfig = {
      ...config,
      databaseDirectory: config.databaseDirectory ?? ".ballast",
    };
    return validateZigbeeNetworkConfig(input).pipe(
      Effect.mapError((error) => new Error(error.message)),
    );
  },
  connect: (config, context) => {
    const databaseDirectory = config.databaseDirectory ?? context.dataDirectory;
    return connectZigbeeNetwork(
      { ...config, databaseDirectory },
      {
        ...(options.createController === undefined
          ? {}
          : { createController: options.createController }),
        onStatus: (status, detail) => context.reportStatus(status, detail),
      },
    );
  },
});

export const zigbeeNetworkResource: ResourceDefinition<
  ZigbeeNetworkConfigType,
  ZigbeeNetworkApi
> = makeZigbeeNetworkResource();

export const zigbeeResources = [zigbeeNetworkResource, zigbeeDeviceResource] as const;
