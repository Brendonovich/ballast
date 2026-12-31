import { join } from "node:path";
import type { ResourceDefinition } from "@ballast/core";
import { Effect, Schema } from "effect";
import {
  connectZigbeeNetwork,
  validateZigbeeNetworkConfig,
  type ZigbeeConnectOptions,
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

/** Default persistent Zigbee data directory, relative to the current working directory. */
export const defaultZigbeeDatabaseDirectory = (networkId: string): string =>
  join(".ballast", "zigbee", networkId);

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
      databaseDirectory: config.databaseDirectory ?? defaultZigbeeDatabaseDirectory("validate"),
    };
    return validateZigbeeNetworkConfig(input).pipe(
      Effect.mapError((error) => new Error(error.message)),
    );
  },
  connect: (config, context) => {
    const databaseDirectory =
      config.databaseDirectory ?? defaultZigbeeDatabaseDirectory(context.id);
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

export const zigbeeResources = [zigbeeNetworkResource] as const;
