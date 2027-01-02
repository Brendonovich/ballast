import { Deferred, Duration, Effect, Exit, Option, Ref } from "effect";
import * as Scope from "effect/Scope";
import {
  LifxProtocolError,
  LifxUnavailable,
  LifxUnreachable,
} from "./errors.ts";
import {
  dispatchDatagram,
  makeRouter,
  type LifxRouter,
} from "./router.ts";
import {
  encodePacket,
  macTarget,
  zeroTarget,
} from "./protocol.ts";
import {
  lifxSocketCapability,
  type LifxRequestSpec,
  type LifxSocketCapability,
} from "./socket.ts";
import { makeNodeTransport, type LifxBindOptions, type LifxTransport } from "./transport.ts";

interface Generation {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly transport: LifxTransport;
  readonly router: LifxRouter;
  readonly failure: Deferred.Deferred<never, LifxUnavailable>;
}

const randomSource = (): number => {
  const value = new Uint32Array(1);
  let source = 0;
  while (source <= 1) {
    crypto.getRandomValues(value);
    source = value[0] ?? 0;
  }
  return source;
};

const sleepMillis = (millis: number) => Effect.sleep(`${millis} millis`);

const unavailableMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) return record.message;
  }
  return fallback;
};

/**
 * Owns one UDP socket generation at a time, its reader loop and its router.
 * On a terminal reader/write failure it reopens automatically while the
 * resource remains alive. Pending requests fail rather than crossing
 * generations.
 */
export interface LifxSocketConnectionOptions {
  readonly id: string;
  readonly bind?: LifxBindOptions;
  readonly onStatus?: (status: "connected" | "reconnecting", detail?: string) => void;
}

export const connectLifxSocket = (
  options: LifxSocketConnectionOptions,
): Effect.Effect<LifxSocketCapability, LifxUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const bind = options.bind ?? {};
    const reportStatus = options.onStatus ?? (() => {});
    let nextGeneration = 0;

    const openGeneration = (): Effect.Effect<Generation, LifxUnavailable, Scope.Scope> =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const generation = yield* Effect.gen(function* () {
          const transport = yield* makeNodeTransport(bind);
          const router = yield* makeRouter(randomSource());
          const failure = yield* Deferred.make<never, LifxUnavailable>();
          const reader = Effect.gen(function* () {
            while (true) {
              const datagrams = yield* transport.receive;
              for (const datagram of datagrams) {
                yield* dispatchDatagram(router, datagram);
              }
            }
          }).pipe(
            Effect.catch((error) => {
              const unavailable = new LifxUnavailable({
                reason: `UDP reader stopped: ${error.reason}`,
              });
              return Deferred.fail(failure, unavailable).pipe(
                Effect.andThen(router.close(unavailable)),
              );
            }),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          yield* reader;
          return {
            id: nextGeneration++,
            scope,
            transport,
            router,
            failure,
          } satisfies Generation;
        }).pipe(
          Scope.provide(scope),
          Effect.mapError((error) =>
            error instanceof LifxUnavailable
              ? error
              : new LifxUnavailable({
                  reason: unavailableMessage(error, "failed to open UDP socket"),
                }),
          ),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
          ),
        );
        // A generation's native socket/reader closes when the resource or that
        // generation is cleaned up. Double-close after a reconnect is safe.
        yield* Effect.addFinalizer(() => Scope.close(generation.scope, Exit.void));
        return generation;
      });

    const initial = yield* openGeneration();
    const current = yield* Ref.make<Generation | undefined>(initial);

    const supervisor = Effect.gen(function* () {
      let generation = initial;
      while (true) {
        const failed = yield* Deferred.await(generation.failure).pipe(
          Effect.catch((error) => Effect.succeed(error)),
        );
        yield* Ref.set(current, undefined);
        yield* Scope.close(generation.scope, Exit.void);
        reportStatus("reconnecting", failed.reason);

        let delay = 250;
        while (true) {
          yield* sleepMillis(delay);
          const opened = yield* openGeneration().pipe(
            Effect.match({
              onFailure: (error) => ({ ok: false as const, error }),
              onSuccess: (next) => ({ ok: true as const, next }),
            }),
          );
          if (opened.ok) {
            generation = opened.next;
            yield* Ref.set(current, generation);
            reportStatus("connected");
            break;
          }
          reportStatus("reconnecting", opened.error.reason);
          delay = Math.min(delay * 2, 5000);
        }
      }
    });

    yield* Effect.forkScoped(supervisor);

    const request: LifxSocketCapability["request"] = (spec: LifxRequestSpec) =>
      Effect.gen(function* () {
        const generation = yield* Ref.get(current);
        if (generation === undefined) {
          return yield* Effect.fail(
            new LifxUnavailable({ reason: "UDP socket is reconnecting" }),
          );
        }
        const { router, transport } = generation;
        const operation = yield* router.createOperation({
          host: spec.endpoint.host,
          targetMac: spec.targetMac,
          responseTypes: spec.responseTypes,
        });

        let target: Uint8Array;
        try {
          target = spec.targetMac === null ? zeroTarget() : macTarget(spec.targetMac);
        } catch (error) {
          return yield* Effect.fail(
            new LifxProtocolError({
              bulb: spec.endpoint.bulb,
              host: spec.endpoint.host,
              reason: unavailableMessage(error, "invalid target MAC"),
            }),
          );
        }

        const cleanup = router.cancel(operation);
        for (let attempt = 0; attempt < spec.timing.attempts; attempt++) {
          const sequence = router.register(operation);
          if (sequence === undefined) {
            yield* cleanup;
            return yield* Effect.fail(
              new LifxUnavailable({ reason: "no free LIFX sequence number" }),
            );
          }
          const packet = encodePacket(
            {
              type: spec.requestType,
              source: router.source,
              target,
              tagged: spec.targetMac === null,
              ackRequired: spec.ackRequired,
              resRequired: spec.resRequired,
              sequence,
            },
            spec.payload,
          );
          const sent = yield* transport.send(packet, spec.endpoint).pipe(
            Effect.match({
              onFailure: (error) => ({ ok: false as const, error }),
              onSuccess: () => ({ ok: true as const }),
            }),
          );
          if (!sent.ok) {
            yield* cleanup;
            return yield* Effect.fail(
              new LifxUnavailable({ reason: sent.error.reason }),
            );
          }

          const response = yield* Deferred.await(operation.deferred).pipe(
            Effect.timeoutOption(Duration.millis(spec.timing.timeoutMs)),
          );
          if (Option.isSome(response)) return response.value;

          if (attempt + 1 < spec.timing.attempts) {
            const delay = Math.min(
              spec.timing.retryDelayMs * 2 ** attempt,
              1000,
            );
            if (delay > 0) {
              const duringDelay = yield* Effect.raceFirst(
                Deferred.await(operation.deferred).pipe(
                  Effect.map((packet) => ({ kind: "response" as const, packet })),
                ),
                sleepMillis(delay).pipe(Effect.as({ kind: "delay" as const })),
              );
              if (duringDelay.kind === "response") return duringDelay.packet;
            }
          }
        }

        yield* cleanup;
        return yield* Effect.fail(
          new LifxUnreachable({
            bulb: spec.endpoint.bulb,
            host: spec.endpoint.host,
            port: spec.endpoint.port,
            attempts: spec.timing.attempts,
            timeoutMs: spec.timing.timeoutMs,
            operation: spec.operation,
          }),
        );
      });

    const capability: LifxSocketCapability = {
      [lifxSocketCapability]: true,
      id: options.id,
      request,
    };
    return capability;
  });
