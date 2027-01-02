import { findByDevice } from "zigbee-herdsman-converters";
import type { ZigbeeSetupResult } from "./types.ts";

type ConverterDevice = Parameters<typeof findByDevice>[0];
type ConverterDefinition = NonNullable<Awaited<ReturnType<typeof findByDevice>>>;

interface EndpointLike {
  readonly getInputClusters?: () =>
    | ReadonlyArray<{ readonly name?: string }>
    | undefined;
  readonly getOutputClusters?: () =>
    | ReadonlyArray<{ readonly name?: string }>
    | undefined;
  readonly bind?: (cluster: string, target: unknown) => Promise<void>;
}

interface DeviceLike {
  readonly ieeeAddr?: string;
  readonly getEndpoint?: (id: number) => EndpointLike | undefined;
  definition?: unknown;
}

interface DefinitionLike {
  readonly onEvent?: (event: {
    readonly type: "start";
    readonly data: {
      readonly device: unknown;
      readonly options: Record<string, unknown>;
      readonly state: Record<string, unknown>;
      readonly deviceExposesChanged: () => void;
    };
  }) => unknown;
  readonly configure?: (
    device: unknown,
    coordinatorEndpoint: unknown,
    definition: unknown,
  ) => unknown;
}

export interface SetupZigbeeDeviceOptions {
  readonly configure?: boolean;
  readonly coordinatorEndpoint?: unknown;
  readonly state?: Record<string, unknown>;
}

const describeError = (error: unknown): string =>
  error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);

const bindClusters = ["genOnOff", "genLevelCtrl", "genScenes", "genPowerCfg"] as const;

/**
 * Load the converter definition for a herdsman device, run its host-side
 * startup hooks (custom clusters/read handlers), and optionally configure/bind
 * the device against the coordinator endpoint.
 */
export const setupZigbeeDevice = async (
  rawDevice: unknown,
  options: SetupZigbeeDeviceOptions = {},
): Promise<ZigbeeSetupResult> => {
  const device = rawDevice as DeviceLike;
  const ieee = typeof device.ieeeAddr === "string" ? device.ieeeAddr : "unknown";
  const errors: Array<string> = [];

  let definition: ConverterDefinition | undefined;
  try {
    definition = await findByDevice(rawDevice as unknown as ConverterDevice);
  } catch (error) {
    errors.push(`find definition: ${describeError(error)}`);
  }
  if (definition === undefined) {
    if (errors.length === 0) errors.push("no converter definition found");
    return { ieee, ok: false, errors };
  }

  const prepared = definition as unknown as DefinitionLike;
  device.definition = definition;

  if (prepared.onEvent !== undefined) {
    try {
      await Promise.resolve(
        prepared.onEvent({
          type: "start",
          data: {
            device: rawDevice,
            options: {},
            state: options.state ?? {},
            deviceExposesChanged: () => {},
          },
        }),
      );
    } catch (error) {
      errors.push(`onEvent start: ${describeError(error)}`);
    }
  }

  if (options.configure === true) {
    if (prepared.configure !== undefined) {
      if (options.coordinatorEndpoint === undefined) {
        errors.push("configure skipped: coordinator endpoint unavailable");
      } else {
        try {
          await Promise.resolve(
            prepared.configure(rawDevice, options.coordinatorEndpoint, definition),
          );
        } catch (error) {
          errors.push(`configure: ${describeError(error)}`);
        }
      }
    }

    const endpoint = device.getEndpoint?.(1);
    if (
      endpoint !== undefined &&
      options.coordinatorEndpoint !== undefined &&
      endpoint.bind !== undefined
    ) {
      const names = (clusters: ReadonlyArray<{ readonly name?: string }> | undefined) =>
        new Set(
          (clusters ?? [])
            .map((cluster) => cluster.name)
            .filter((name): name is string => typeof name === "string"),
        );
      const inputNames = names(endpoint.getInputClusters?.());
      const outputNames = names(endpoint.getOutputClusters?.());
      for (const cluster of bindClusters) {
        if (!inputNames.has(cluster) && !outputNames.has(cluster)) continue;
        try {
          await endpoint.bind(cluster, options.coordinatorEndpoint);
        } catch (error) {
          errors.push(`bind ${cluster}: ${describeError(error)}`);
        }
      }
    }
  }

  return { ieee, ok: errors.length === 0, errors };
};
