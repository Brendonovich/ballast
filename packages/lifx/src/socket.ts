import type { Effect } from "effect";
import type {
  LifxProtocolError,
  LifxUnavailable,
  LifxUnreachable,
} from "./errors.ts";
import type { DecodedPacket } from "./protocol.ts";

export interface LifxRequestEndpoint {
  readonly bulb: string;
  readonly host: string;
  readonly port: number;
}

export interface LifxRequestTiming {
  readonly timeoutMs: number;
  readonly attempts: number;
  readonly retryDelayMs: number;
}

export interface LifxRequestSpec {
  readonly endpoint: LifxRequestEndpoint;
  readonly timing: LifxRequestTiming;
  readonly operation: string;
  readonly requestType: number;
  readonly payload: Uint8Array;
  /** null means a tagged GetService identity probe with a zero target. */
  readonly targetMac: string | null;
  readonly ackRequired: boolean;
  readonly resRequired: boolean;
  readonly responseTypes: ReadonlySet<number>;
}

/**
 * Shared socket service consumed by bulb resources. It owns sequencing,
 * retries, the UDP reader/writer and reconnect generations. It does not order
 * writes between tasks; each bulb driver serializes its own commands.
 */
export interface LifxSocketClient {
  readonly request: (
    spec: LifxRequestSpec,
  ) => Effect.Effect<DecodedPacket, LifxProtocolError | LifxUnavailable | LifxUnreachable>;
}

/** Marker carried by LIFX socket resources and injected into bulb resources. */
export const lifxSocketCapability = Symbol.for("@ballast/lifx/socket");

export interface LifxSocketCapability extends LifxSocketClient {
  readonly [lifxSocketCapability]: true;
  readonly id: string;
}
