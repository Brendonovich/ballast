import { NodeDatagramSocket } from "@effect/platform-node";
import { Effect } from "effect";
import * as NetAddress from "effect/net/NetAddress";
import type { Scope } from "effect/Scope";
import { LifxTransportError } from "./errors.ts";

export interface LifxEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface ReceivedDatagram {
  readonly payload: Uint8Array;
  readonly host: string;
  readonly port: number;
}

/**
 * Minimal datagram surface used by the LIFX connection and tests. A transport
 * is owned by one scope and must be read continuously to service writes.
 */
export interface LifxTransport {
  readonly send: (
    packet: Uint8Array,
    to: LifxEndpoint,
  ) => Effect.Effect<void, LifxTransportError>;
  /** Pull the next received datagrams. Keeps the reader open and draining. */
  readonly receive: Effect.Effect<ReadonlyArray<ReceivedDatagram>, LifxTransportError>;
}

export interface LifxBindOptions {
  readonly address?: string;
  readonly port?: number;
}

const describe = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown; readonly _tag?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) return record.message;
    if (typeof record._tag === "string") return record._tag;
  }
  return String(error);
};

const transportError = (error: unknown, prefix: string): LifxTransportError =>
  new LifxTransportError({ reason: `${prefix}: ${describe(error)}` });

/** NodeDatagramSocket adapter. The reader is acquired eagerly and owns the native socket. */
export const makeNodeTransport = (
  options: LifxBindOptions = {},
): Effect.Effect<LifxTransport, LifxTransportError, Scope> =>
  Effect.gen(function* () {
    const bind = {
      ...(options.address === undefined ? {} : { address: options.address }),
      port: options.port ?? 0,
    };
    const socket = yield* NodeDatagramSocket.make({ bind }).pipe(
      Effect.mapError((error) => transportError(error, "open UDP socket")),
    );
    const reader = yield* socket.reader.pipe(
      Effect.mapError((error) => transportError(error, "open UDP reader")),
    );
    const writer = yield* socket.writer;
    return {
      send: (packet, to) => {
        let address: NetAddress.InetAddress;
        try {
          address = NetAddress.inetAddressFromIpStringUnsafe(to.host, to.port);
        } catch (error) {
          return Effect.fail(transportError(error, `resolve ${to.host}:${to.port}`));
        }
        return writer.write({ payload: packet, address }).pipe(
          Effect.mapError((error) => transportError(error, "send UDP datagram")),
        );
      },
      receive: reader.pull.pipe(
        Effect.map((datagrams) =>
          datagrams.map((datagram) => ({
            payload: datagram.payload,
            host: NetAddress.formatHost(datagram.address),
            port: datagram.address.port,
          })),
        ),
        Effect.mapError((error) => transportError(error, "receive UDP datagram")),
      ),
    };
  });
