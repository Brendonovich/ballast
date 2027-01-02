import { Deferred, Duration, Effect, Queue, Ref } from "effect";
import type { Scope } from "effect/Scope";
import { decodeWireHsbk, resolveColor, type ColorInput, type Hsbk, type WireHsbk } from "./color.ts";
import {
  LifxInvalidRequest,
  LifxProtocolError,
  LifxUnreachable,
  type LifxError,
  type SetOutcome,
} from "./errors.ts";
import {
  encodeSetColorPayload,
  encodeSetPowerPayload,
  packetType,
  parseLightState,
  parseStateService,
  targetMac,
  isZeroTarget,
  type DecodedPacket,
} from "./protocol.ts";
import type { LifxSocketClient, LifxRequestEndpoint, LifxRequestTiming } from "./socket.ts";

export interface BulbState {
  readonly power: boolean;
  readonly color: Hsbk;
  readonly label: string;
}

export interface BulbTarget {
  readonly color?: ColorInput;
  readonly power?: boolean;
}

export interface SetOptions {
  /** Fade duration sent to the bulb. */
  readonly transition?: Duration.Input;
  /**
   * When `set` resolves. `"ack"` (default) resolves once the bulb acknowledges
   * the packets; `"transition"` also waits the fade duration. Neither confirms
   * that a subsequent `get()` already reports the new state.
   */
  readonly wait?: "ack" | "transition";
}

export interface LifxBulbConfig {
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly attempts: number;
  readonly retryDelayMs: number;
  readonly quiesceMs: number;
}

export interface LifxBulbDriver<R = never> {
  /**
   * Deliver the target to the bulb. Resolves on acknowledgement (or after the
   * requested transition when `wait: "transition"`); it does not confirm that
   * the bulb's reported state has updated yet. Use `get()` with a short
   * settle delay or poll when confirmed readback is required.
   */
  readonly set: (
    target: BulbTarget,
    options?: SetOptions,
  ) => Effect.Effect<SetOutcome, LifxError, R>;
  readonly get: () => Effect.Effect<BulbState, LifxError, R>;
}

interface ResolvedCommand {
  readonly generation: number;
  readonly color: WireHsbk | undefined;
  readonly power: boolean | undefined;
  readonly transitionMs: number;
  readonly wait: "ack" | "transition";
  readonly deferred: Deferred.Deferred<SetOutcome, LifxError>;
}

interface Identity {
  readonly mac: string;
  readonly host: string;
  readonly port: number;
}

const ACK_TYPES: ReadonlySet<number> = new Set([packetType.acknowledgement]);
const STATE_SERVICE_TYPES: ReadonlySet<number> = new Set([packetType.stateService]);
const LIGHT_STATE_TYPES: ReadonlySet<number> = new Set([packetType.lightState]);

const durationMs = (
  input: Duration.Input | undefined,
  bulb: string,
): Effect.Effect<number, LifxInvalidRequest> =>
  Effect.gen(function* () {
    if (input === undefined) return 0;
    let millis: number;
    try {
      millis = Duration.toMillis(input);
    } catch {
      return yield* Effect.fail(
        new LifxInvalidRequest({
          bulb,
          field: "transition",
          reason: "transition must be a finite non-negative duration",
        }),
      );
    }
    if (!Number.isFinite(millis) || millis < 0 || millis > 0xffff_ffff) {
      return yield* Effect.fail(
        new LifxInvalidRequest({
          bulb,
          field: "transition",
          reason: "transition must be between 0ms and 4294967295ms",
        }),
      );
    }
    return Math.round(millis);
  });

const parseIdentity = (
  packet: DecodedPacket,
  config: LifxBulbConfig,
): Effect.Effect<Identity, LifxProtocolError> =>
  Effect.gen(function* () {
    const fail = (reason: string) =>
      new LifxProtocolError({ bulb: config.name, host: config.host, reason });
    const parsed = parseStateService(packet.payload);
    if (!parsed.ok) return yield* Effect.fail(fail(parsed.reason));
    if (parsed.value.service !== 1) {
      return yield* Effect.fail(fail(`unsupported LIFX service ${parsed.value.service}`));
    }
    if (parsed.value.port < 1 || parsed.value.port > 65535) {
      return yield* Effect.fail(fail(`invalid service port ${parsed.value.port}`));
    }
    if (isZeroTarget(packet.header.target)) {
      return yield* Effect.fail(fail("StateService reply did not contain a bulb MAC"));
    }
    let mac: string;
    try {
      mac = targetMac(packet.header.target);
    } catch (error) {
      return yield* Effect.fail(fail(error instanceof Error ? error.message : String(error)));
    }
    return { mac, host: config.host, port: parsed.value.port };
  });

/** Per-bulb latest-target driver. One worker owns command ordering and delivery. */
export const makeBulbDriver = (
  config: LifxBulbConfig,
  socket: LifxSocketClient,
): Effect.Effect<LifxBulbDriver, never, Scope> =>
  Effect.gen(function* () {
    const desired = yield* Ref.make<ResolvedCommand | undefined>(undefined);
    const wake = yield* Queue.unbounded<number>();
    let nextGeneration = 0;
    let identity: Identity | undefined;
    let deliveredGeneration = -1;

    const timing: LifxRequestTiming = {
      timeoutMs: config.timeoutMs,
      attempts: config.attempts,
      retryDelayMs: config.retryDelayMs,
    };

    const endpointFor = (id: Identity): LifxRequestEndpoint => ({
      bulb: config.name,
      host: id.host,
      port: id.port,
    });

    const ensureIdentity = (): Effect.Effect<Identity, LifxError> =>
      Effect.gen(function* () {
        if (identity !== undefined) return identity;
        const response = yield* socket.request({
          endpoint: { bulb: config.name, host: config.host, port: config.port },
          timing,
          operation: "GetService",
          requestType: packetType.getService,
          payload: new Uint8Array(),
          targetMac: null,
          ackRequired: false,
          resRequired: true,
          responseTypes: STATE_SERVICE_TYPES,
        });
        const learned = yield* parseIdentity(response, config);
        const previous = identity as Identity | undefined;
        if (previous !== undefined && previous.mac !== learned.mac) {
          yield* Effect.logWarning(
            `LIFX bulb "${config.name}" at ${config.host} changed identity from ${previous.mac} to ${learned.mac}`,
          );
        }
        identity = learned;
        return learned;
      });

    const clearIdentityOnFailure = (error: LifxError): Effect.Effect<void> =>
      error instanceof LifxUnreachable ? Effect.sync(() => { identity = undefined; }) : Effect.void;

    const sendAckStep = (
      type: number,
      payload: Uint8Array,
      operation: string,
    ): Effect.Effect<void, LifxError> =>
      Effect.gen(function* () {
        const id = yield* ensureIdentity();
        yield* socket.request({
          endpoint: endpointFor(id),
          timing,
          operation,
          requestType: type,
          payload,
          targetMac: id.mac,
          ackRequired: true,
          resRequired: false,
          responseTypes: ACK_TYPES,
        });
      }).pipe(Effect.tapError(clearIdentityOnFailure), Effect.asVoid);

    const deliver = (command: ResolvedCommand): Effect.Effect<void, LifxError> =>
      Effect.gen(function* () {
        if (command.color !== undefined) {
          yield* sendAckStep(
            packetType.lightSetColor,
            encodeSetColorPayload(command.color, command.transitionMs),
            "SetColor",
          );
        }
        if (command.power !== undefined) {
          yield* sendAckStep(
            packetType.lightSetPower,
            encodeSetPowerPayload(command.power, command.transitionMs),
            "SetPower",
          );
        }
      });

    const completeTransition = (
      command: ResolvedCommand,
    ): Effect.Effect<void, never, Scope> =>
      Effect.gen(function* () {
        const isCurrent = yield* Ref.get(desired).pipe(
          Effect.map((current) => current?.generation === command.generation),
        );
        if (!isCurrent || Deferred.isDoneUnsafe(command.deferred)) return;
        if (command.transitionMs === 0) {
          yield* Deferred.succeed(command.deferred, {
            status: "applied",
            waitedFor: "transition",
          });
          return;
        }
        yield* Effect.forkScoped(
          Effect.sleep(`${command.transitionMs} millis`).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const stillCurrent = yield* Ref.get(desired).pipe(
                  Effect.map((current) => current?.generation === command.generation),
                );
                if (!stillCurrent || Deferred.isDoneUnsafe(command.deferred)) return;
                yield* Deferred.succeed(command.deferred, {
                  status: "applied",
                  waitedFor: "transition",
                });
              }),
            ),
          ),
        );
      });

    const worker = Effect.gen(function* () {
      while (true) {
        const current = yield* Ref.get(desired);
        if (current === undefined || current.generation <= deliveredGeneration) {
          yield* Queue.take(wake);
          continue;
        }
        const command = current;
        const result = yield* deliver(command).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: () => ({ ok: true as const }),
          }),
        );
        deliveredGeneration = command.generation;
        if (result.ok) {
          const latest = yield* Ref.get(desired);
          if (
            latest?.generation === command.generation &&
            !Deferred.isDoneUnsafe(command.deferred)
          ) {
            if (command.wait === "ack") {
              yield* Deferred.succeed(command.deferred, {
                status: "applied",
                waitedFor: "ack",
              });
            } else {
              yield* completeTransition(command);
            }
          }
          continue;
        }
        const latest = yield* Ref.get(desired);
        if (latest?.generation === command.generation && !Deferred.isDoneUnsafe(command.deferred)) {
          yield* Deferred.fail(command.deferred, result.error);
        }
        if (
          latest !== undefined &&
          latest.generation > command.generation &&
          config.quiesceMs > 0
        ) {
          yield* Effect.sleep(`${config.quiesceMs} millis`);
        }
      }
    });

    yield* Effect.forkScoped(worker);

    const set: LifxBulbDriver["set"] = (target, options) =>
      Effect.gen(function* () {
        if (target.color === undefined && target.power === undefined) {
          return yield* Effect.fail(
            new LifxInvalidRequest({
              bulb: config.name,
              field: "target",
              reason: "target must set color, power, or both",
            }),
          );
        }
        const color =
          target.color === undefined
            ? undefined
            : yield* resolveColor(target.color, config.name);
        const transitionMs = yield* durationMs(options?.transition, config.name);
        const wait = options?.wait ?? "ack";
        const deferred = yield* Deferred.make<SetOutcome, LifxError>();
        const command: ResolvedCommand = {
          generation: nextGeneration++,
          color,
          power: target.power,
          transitionMs,
          wait,
          deferred,
        };
        const previous = yield* Ref.getAndSet(desired, command);
        if (previous !== undefined && !Deferred.isDoneUnsafe(previous.deferred)) {
          yield* Deferred.succeed(previous.deferred, { status: "superseded" });
        }
        yield* Queue.offer(wake, command.generation);
        return yield* Deferred.await(deferred);
      });

    const get: LifxBulbDriver["get"] = () =>
      Effect.gen(function* () {
        const id = yield* ensureIdentity();
        const response = yield* socket.request({
          endpoint: endpointFor(id),
          timing,
          operation: "GetColor",
          requestType: packetType.lightGet,
          payload: new Uint8Array(),
          targetMac: id.mac,
          ackRequired: false,
          resRequired: true,
          responseTypes: LIGHT_STATE_TYPES,
        }).pipe(Effect.tapError(clearIdentityOnFailure));
        const parsed = parseLightState(response.payload);
        if (!parsed.ok) {
          return yield* Effect.fail(
            new LifxProtocolError({
              bulb: config.name,
              host: id.host,
              reason: parsed.reason,
            }),
          );
        }
        return {
          power: parsed.value.on,
          color: decodeWireHsbk(parsed.value.hsbk),
          label: parsed.value.label,
        };
      });

    return { set, get };
  });
