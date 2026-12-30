import type { OBSSocket } from "@sceneify/core";
import { Schema } from "effect";
import type { ResourceDefinition } from "@ballast/core";
import { connectReconnectingOBS, type ReconnectingOBSConnectionOptions } from "@ballast/effect-obs";

export const obsConnectionKind = "obs.connection";

export const OBSConfigSchema: Schema.Struct<{ readonly url: Schema.String; readonly password: Schema.optional<Schema.String>; }> = Schema.Struct({
  url: Schema.String,
  password: Schema.optional(Schema.String),
});

export type OBSConfig = Schema.Schema.Type<typeof OBSConfigSchema>;

/**
 * Internal resource factory. The options exist so tests can inject a mock
 * socket; callers outside this package use the `OBS` API instead.
 */
export const makeOBSConnectionResource = (
  options?: ReconnectingOBSConnectionOptions,
): ResourceDefinition<OBSConfig, OBSSocket.OBSSocket> => ({
  kind: obsConnectionKind,
  config: OBSConfigSchema,
  connect: (config, context) =>
    connectReconnectingOBS(
      config.password === undefined
        ? { url: config.url }
        : { url: config.url, password: config.password },
      {
        ...options,
        onStatus: (status, detail) => context.reportStatus(status, detail),
      },
    ),
});

export const obsConnectionResource = makeOBSConnectionResource();

export const obsResources = [obsConnectionResource] as const;
