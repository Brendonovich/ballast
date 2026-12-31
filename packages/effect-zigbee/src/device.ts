import { Effect, Stream } from "effect";
import type { ZigbeeError } from "./errors.ts";
import type {
  ZigbeeDeviceInfo,
  ZigbeeEvent,
  ZigbeeNetworkApi,
} from "./types.ts";

const ieeePattern = /^0x[0-9a-f]{16}$/i;

export const normalizeZigbeeIeee = (value: string): string => value.trim().toLowerCase();

export const isValidZigbeeIeee = (value: string): boolean =>
  ieeePattern.test(value.trim());

export interface ZigbeeDeviceApi {
  /** Normalized IEEE address of this device. */
  readonly ieee: string;
  /** Events from the parent network filtered to this device. */
  readonly events: Stream.Stream<ZigbeeEvent, never>;
  /** Latest known device metadata from the parent network, or undefined if not present. */
  readonly info: () => Effect.Effect<ZigbeeDeviceInfo | undefined, ZigbeeError>;
}

/** Build a non-owning device view over an already-connected Zigbee network. */
export const makeZigbeeDevice = (
  network: ZigbeeNetworkApi,
  ieee: string,
): ZigbeeDeviceApi => {
  const normalized = normalizeZigbeeIeee(ieee);
  return {
    ieee: normalized,
    events: network.events.pipe(
      Stream.filter(
        (event) =>
          event.ieee !== undefined && event.ieee.toLowerCase() === normalized,
      ),
    ),
    info: () =>
      network
        .devices()
        .pipe(
          Effect.map((devices) =>
            devices.find((device) => device.ieee.toLowerCase() === normalized),
          ),
        ),
  };
};
