import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Ballast from "@ballast/core";

export const childProcessState = {
  program: false,
  producer: false,
};

const echo = Effect.scoped(
  Effect.gen(function* () {
    const handle = yield* ChildProcess.make(
      "node",
      ["-e", "process.stdout.write('ok')"],
      { stdin: "ignore" },
    );
    const output = yield* Stream.decodeText(handle.all).pipe(Stream.mkString);
    const exitCode = yield* handle.exitCode;
    return Number(exitCode) === 0 && output === "ok";
  }),
);

const check = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ok = yield* echo;
  return typeof spawner.spawn === "function" && ok;
});

export default Ballast.script(function* () {
  const events = yield* Ballast.makeSubscription<never>(
    { id: "child-process" },
    () =>
      Effect.gen(function* () {
        childProcessState.producer = yield* check;
        return yield* Effect.never;
      }),
  );

  return Effect.all(
    [
      Effect.gen(function* () {
        childProcessState.program = yield* check;
        yield* Effect.never;
      }),
      events.forEach(() => Effect.void),
    ],
    { concurrency: "unbounded", discard: true },
  );
});
