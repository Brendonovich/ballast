import { Deferred, Effect } from "effect";
import { LifxProtocolError, LifxUnavailable } from "./errors.ts";
import { decodePacket, isZeroTarget, packetType, type DecodedPacket } from "./protocol.ts";

export interface ResponseExpectation {
  readonly host: string;
  /** null means a tagged GetService probe, whose reply supplies the bulb MAC. */
  readonly targetMac: string | null;
  readonly responseTypes: ReadonlySet<number>;
}

export interface RouterOperation {
  readonly id: number;
  readonly expectation: ResponseExpectation;
  readonly deferred: Deferred.Deferred<DecodedPacket, LifxProtocolError | LifxUnavailable>;
}

export interface LifxRouter {
  readonly source: number;
  readonly createOperation: (
    expectation: ResponseExpectation,
  ) => Effect.Effect<RouterOperation>;
  /** Register one transmission attempt, retaining earlier attempts for late ACKs. */
  readonly register: (operation: RouterOperation) => number | undefined;
  readonly handle: (
    packet: DecodedPacket,
    host: string,
  ) => Effect.Effect<void>;
  readonly fail: (
    operation: RouterOperation,
    error: LifxProtocolError | LifxUnavailable,
  ) => Effect.Effect<void>;
  readonly cancel: (operation: RouterOperation) => Effect.Effect<void>;
  readonly close: (error: LifxUnavailable) => Effect.Effect<void>;
}

const formatTarget = (target: Uint8Array): string =>
  Array.from(target.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join(":");

const matches = (
  operation: RouterOperation,
  packet: DecodedPacket,
  host: string,
  source: number,
): boolean => {
  const { header } = packet;
  if (header.source !== source) return false;
  if (host !== operation.expectation.host) return false;
  if (!operation.expectation.responseTypes.has(header.type)) return false;
  if (header.type === packetType.acknowledgement && packet.payload.length !== 0) return false;
  if (operation.expectation.targetMac === null) return true;
  if (isZeroTarget(header.target)) return false;
  return formatTarget(header.target) === operation.expectation.targetMac;
};

/** Create one socket generation's request correlation state. */
export const makeRouter = (source: number): Effect.Effect<LifxRouter> =>
  Effect.sync(() => {
    let nextOperationId = 0;
    const pending = new Map<number, RouterOperation>();
    const sequencesByOperation = new Map<number, Set<number>>();

    const remove = (operation: RouterOperation): void => {
      const sequences = sequencesByOperation.get(operation.id);
      if (sequences === undefined) return;
      for (const sequence of sequences) {
        if (pending.get(sequence) === operation) pending.delete(sequence);
      }
      sequencesByOperation.delete(operation.id);
    };

    const router: LifxRouter = {
      source,
      createOperation: (expectation) =>
        Deferred.make<DecodedPacket, LifxProtocolError | LifxUnavailable>().pipe(
          Effect.map((deferred) => ({
            id: nextOperationId++,
            expectation,
            deferred,
          })),
        ),
      register: (operation) => {
        let sequences = sequencesByOperation.get(operation.id);
        if (sequences === undefined) {
          sequences = new Set<number>();
          sequencesByOperation.set(operation.id, sequences);
        }
        for (let offset = 0; offset < 256; offset++) {
          const sequence = (operation.id + offset) & 0xff;
          if (pending.has(sequence) || sequences.has(sequence)) continue;
          sequences.add(sequence);
          pending.set(sequence, operation);
          return sequence;
        }
        return undefined;
      },
      handle: (packet, host) =>
        Effect.gen(function* () {
          const header = packet.header;
          if (header.source !== source) return;
          const operation = pending.get(header.sequence);
          if (operation === undefined) return;
          if (!matches(operation, packet, host, source)) return;
          remove(operation);
          yield* Deferred.succeed(operation.deferred, packet);
        }),
      fail: (operation, error) =>
        Effect.gen(function* () {
          remove(operation);
          yield* Deferred.fail(operation.deferred, error);
        }),
      cancel: (operation) =>
        Effect.sync(() => {
          remove(operation);
        }),
      close: (error) =>
        Effect.gen(function* () {
          const seen = new Set<number>();
          for (const operation of pending.values()) {
            if (seen.has(operation.id)) continue;
            seen.add(operation.id);
            remove(operation);
            yield* Deferred.fail(operation.deferred, error);
          }
          pending.clear();
          sequencesByOperation.clear();
        }),
    };
    return router;
  });

/** Decode one datagram and dispatch it. Invalid or unrelated packets are ignored. */
export const dispatchDatagram = (
  router: LifxRouter,
  datagram: { readonly payload: Uint8Array; readonly host: string },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const decoded = decodePacket(datagram.payload);
    if (!decoded.ok) return;
    yield* router.handle(decoded.packet, datagram.host);
  });
