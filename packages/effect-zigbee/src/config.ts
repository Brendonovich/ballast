import { Effect } from "effect";
import { ZigbeeConfigError } from "./errors.ts";
import { zigbeeAdapters, type ZigbeeNetworkConfig } from "./types.ts";

const fail = (field: string, reason: string): Effect.Effect<never, ZigbeeConfigError> =>
  Effect.fail(new ZigbeeConfigError({ field, reason }));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validByteArray = (
  value: ReadonlyArray<number>,
  length: number,
): boolean =>
  value.length === length &&
  value.every((entry) => Number.isInteger(entry) && entry >= 0 && entry <= 255);

export const validateZigbeeNetworkConfig = (
  config: ZigbeeNetworkConfig,
): Effect.Effect<void, ZigbeeConfigError> =>
  Effect.gen(function* () {
    if (
      typeof config.databaseDirectory !== "string" ||
      config.databaseDirectory.trim().length === 0
    ) {
      return yield* fail("databaseDirectory", "must be a non-empty directory path");
    }
    if (config.adapter !== undefined && !zigbeeAdapters.includes(config.adapter)) {
      return yield* fail("adapter", `must be one of ${zigbeeAdapters.join(", ")}`);
    }
    if (config.port !== undefined) {
      if (typeof config.port !== "string" || config.port.trim().length === 0) {
        return yield* fail("port", "must be a non-empty path, URL or mdns service");
      }
      if (config.port.startsWith("tcp://") || config.port.startsWith("socket://")) {
        let url: URL;
        try {
          url = new URL(config.port);
        } catch {
          return yield* fail("port", "TCP port must be tcp://<host>:<port>");
        }
        if (url.port.length === 0) {
          return yield* fail("port", "TCP port must include an explicit port");
        }
        if (config.adapter === undefined) {
          return yield* fail(
            "adapter",
            "is required for tcp:// and socket:// coordinator ports (adapter cannot be discovered over TCP)",
          );
        }
      }
      if (config.port.startsWith("mdns://") && config.port.length === "mdns://".length) {
        return yield* fail("port", "mdns port must name a service type, e.g. mdns://<service>");
      }
    }
    if (config.channel !== undefined) {
      if (!Number.isInteger(config.channel) || config.channel < 11 || config.channel > 26) {
        return yield* fail("channel", "must be an integer between 11 and 26");
      }
    }
    if (config.panId !== undefined) {
      if (!Number.isInteger(config.panId) || config.panId < 1 || config.panId > 0xfffe) {
        return yield* fail("panId", "must be an integer between 1 and 0xFFFE");
      }
    }
    if (config.extendedPanId !== undefined && !validByteArray(config.extendedPanId, 8)) {
      return yield* fail("extendedPanId", "must contain 8 bytes (0-255)");
    }
    if (config.networkKey !== undefined && !validByteArray(config.networkKey, 16)) {
      return yield* fail("networkKey", "must contain 16 bytes (0-255)");
    }
    if (config.baudRate !== undefined) {
      if (!Number.isInteger(config.baudRate) || config.baudRate <= 0) {
        return yield* fail("baudRate", "must be a positive integer");
      }
    }
    if (config.transmitPower !== undefined) {
      if (!Number.isInteger(config.transmitPower) || config.transmitPower < -128 || config.transmitPower > 127) {
        return yield* fail("transmitPower", "must be an integer between -128 and 127");
      }
    }
    if (config.reconnectDelayMs !== undefined) {
      if (!Number.isInteger(config.reconnectDelayMs) || config.reconnectDelayMs < 10) {
        return yield* fail("reconnectDelayMs", "must be an integer of at least 10ms");
      }
    }
  });

export const describeZigbeeError = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  if (isRecord(error)) {
    if (typeof error.message === "string" && error.message.length > 0) return error.message;
    if (typeof error.reason === "string" && error.reason.length > 0) return error.reason;
  }
  return String(error);
};
