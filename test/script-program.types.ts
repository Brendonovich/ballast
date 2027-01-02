import { Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { Sceneify } from "@sceneify/core";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";

// @ts-expect-error Sceneify is not supplied by the runner
export const missingLayer = Ballast.script(function* () {
  const events = yield* Ballast.makeSubscription<string>({ id: "events" }, () => Effect.never);
  return events.forEach(() => Effect.asVoid(Sceneify.Sceneify));
});

export const providedLayer = Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const events = yield* Ballast.makeSubscription<string>({ id: "events" }, () => Effect.never);
  return events.forEach(() => Effect.asVoid(Sceneify.Sceneify)).pipe(
    Effect.provide(Sceneify.layer.pipe(Layer.provideMerge(obs.layer))),
  );
}) satisfies Ballast.Project;

export const effectInitializer = Ballast.script(Effect.succeed(Effect.void));
// @ts-expect-error Effect overload must also return a runtime Effect
export const invalidEffectInitializer = Ballast.script(Effect.void);
// @ts-expect-error ScriptHost is not supplied at runtime
export const runtimeDeclaration = Ballast.script(Effect.succeed(Effect.asVoid(Ballast.ScriptHost)));
export const runtimeHttpClient = Ballast.script(
  Effect.succeed(Effect.asVoid(HttpClient.HttpClient)),
) satisfies Ballast.Project;
export const runtimeChildProcess = Ballast.script(
  Effect.succeed(Effect.asVoid(ChildProcessSpawner.ChildProcessSpawner)),
) satisfies Ballast.Project;
