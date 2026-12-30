import { Cause, Deferred, Effect, Exit } from "effect";
import * as Ballast from "@ballast/core";

export const lifetimeState = {
  mode: "complete" as "complete" | "program-fails" | "producer-fails" | "producer-completes",
  events: [] as string[],
};

const record = (event: string) => Effect.sync(() => { lifetimeState.events.push(event); });
const finish = (name: string) => (exit: Exit.Exit<unknown, unknown>) =>
  record(`${name}:${Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "finalized"}`);

export default Ballast.script(function* () {
  const host = yield* Ballast.ScriptHost;
  yield* host.declare({ kind: "test.lifetime", id: "lifetime" });
  yield* host.addRequirement("lifetime", { subscription: "lifetime" });
  const producerStarted = yield* Deferred.make<void>();
  const programStarted = yield* Deferred.make<void>();
  const producerFinished = yield* Deferred.make<void>();
  yield* Ballast.makeSubscription({ id: "lifetime" }, (publish) =>
    Effect.gen(function* () {
      yield* record("producer:started");
      yield* Deferred.succeed(producerStarted, undefined);
      yield* Deferred.await(programStarted);
      yield* publish("event");
      if (lifetimeState.mode === "producer-fails") {
        return yield* Effect.fail(new Error("producer boom"));
      }
      if (lifetimeState.mode === "producer-completes") return;
      yield* Effect.never;
    }).pipe(
      Effect.onExit(finish("producer")),
      Effect.ensuring(Deferred.succeed(producerFinished, undefined)),
    ),
  );
  return Effect.gen(function* () {
    yield* record("program:started");
    yield* Deferred.succeed(programStarted, undefined);
    yield* Deferred.await(producerStarted);
    if (lifetimeState.mode === "producer-fails") yield* Effect.never;
    if (lifetimeState.mode === "program-fails") {
      return yield* Effect.fail(new Error("program boom"));
    }
    if (lifetimeState.mode === "producer-completes") {
      yield* Deferred.await(producerFinished);
      yield* record("program:after-producer");
    }
  }).pipe(Effect.onExit(finish("program")));
});
