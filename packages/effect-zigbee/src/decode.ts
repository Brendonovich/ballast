import {
  findByDevice,
  postProcessConvertedFromZigbeeMessage,
} from "zigbee-herdsman-converters";
import type { ZigbeeMessagePayload } from "./types.ts";

export interface DecodedZigbeeMessage {
  readonly data: Readonly<Record<string, unknown>>;
  readonly action: string | undefined;
}

type ConverterDevice = Parameters<typeof findByDevice>[0];
type ConverterDefinition = NonNullable<Awaited<ReturnType<typeof findByDevice>>>;

interface ConverterLike {
  readonly cluster: string | number;
  readonly type: string | ReadonlyArray<string>;
  readonly convert: (
    model: ConverterDefinition,
    msg: ZigbeeMessagePayload,
    publish: (payload: unknown) => void,
    options: Record<string, unknown>,
    meta: {
      readonly state: Record<string, unknown>;
      readonly device: ZigbeeMessagePayload["device"];
      readonly deviceExposesChanged: () => void;
    },
  ) => unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const converterMatches = (converter: ConverterLike, message: ZigbeeMessagePayload): boolean => {
  if (converter.cluster !== message.cluster) return false;
  const types: ReadonlyArray<string> = Array.isArray(converter.type)
    ? converter.type
    : [converter.type];
  return types.includes(message.type);
};

/**
 * Create a message decoder backed by zigbee-herdsman-converters definitions.
 * Device definitions are cached per ieee/model/manufacturer identity; converter
 * failures are swallowed so the event stream stays alive for other devices.
 */
export const makeZigbeeMessageDecoder = (): ((
  message: ZigbeeMessagePayload,
) => Promise<DecodedZigbeeMessage>) => {
  const definitions = new Map<string, Promise<ConverterDefinition | undefined>>();

  const definitionFor = (
    device: ZigbeeMessagePayload["device"],
  ): Promise<ConverterDefinition | undefined> => {
    const key = `${device.ieeeAddr}|${device.modelID ?? ""}|${device.manufacturerName ?? ""}`;
    const existing = definitions.get(key);
    if (existing !== undefined) return existing;
    const pending = findByDevice(device as unknown as ConverterDevice)
      .then((definition) => definition)
      .catch(() => undefined);
    definitions.set(key, pending);
    return pending;
  };

  return async (message) => {
    const definition = await definitionFor(message.device);
    const data: Record<string, unknown> = {};

    if (definition !== undefined) {
      const converters = definition.fromZigbee
        .map((converter) => converter as unknown as ConverterLike)
        .filter((converter) => converterMatches(converter, message));

      for (const converter of converters) {
        try {
          const published: Array<Record<string, unknown>> = [];
          const publish = (payload: unknown): void => {
            if (isRecord(payload)) published.push(payload);
          };
          const meta = {
            state: {},
            device: message.device,
            deviceExposesChanged: () => {},
          };
          const returned = await Promise.resolve(
            converter.convert(definition, message, publish, {}, meta),
          );
          if (isRecord(returned)) published.push(returned);
          else if (Array.isArray(returned)) {
            for (const item of returned) {
              if (isRecord(item)) published.push(item);
            }
          }
          if (published.length === 0) continue;
          const combined = Object.assign({}, ...published) as Record<string, unknown>;
          try {
            postProcessConvertedFromZigbeeMessage(
              definition,
              combined,
              {},
              message.device as unknown as ConverterDevice,
            );
          } catch {
            // Calibration hints are optional; keep the raw converted payload.
          }
          Object.assign(data, combined);
        } catch {
          // A single converter failure must not break the network event stream.
        }
      }
    }

    const action = typeof data.action === "string" ? data.action : undefined;
    return { data, action };
  };
};
