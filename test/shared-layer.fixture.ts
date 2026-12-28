import { Context, Effect, Layer, Stream } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export interface CounterService {
  readonly id: number;
  readonly inc: Effect.Effect<number>;
  readonly get: Effect.Effect<number>;
}

export class Counter extends Context.Service<Counter, CounterService>()("test/Counter") {}

export interface DerivedService {
  readonly counterId: number;
}

export class Derived extends Context.Service<Derived, DerivedService>()("test/Derived") {}

export const layerState = {
  builds: 0,
  finalizers: 0,
  seenIds: [] as number[],
  derivedCounterIds: [] as number[],
  counts: [] as number[],
  spanNames: [] as string[],
  spanIds: [] as string[],
  historyLengths: [] as number[],
  filteredScenes: [] as string[],
  filteredSpanNames: [] as string[],
  reset() {
    this.builds = 0;
    this.finalizers = 0;
    this.seenIds = [];
    this.derivedCounterIds = [];
    this.counts = [];
    this.spanNames = [];
    this.spanIds = [];
    this.historyLengths = [];
    this.filteredScenes = [];
    this.filteredSpanNames = [];
  },
};

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, {
    id: "shared-layer-sub",
    display: "Scene Changed",
  });

  const counterLayer = yield* Ballast.layer(
    Layer.effect(
      Counter,
      Effect.acquireRelease(
        Effect.sync(() => {
          layerState.builds += 1;
          const id = layerState.builds;
          let count = 0;
          return {
            id,
            inc: Effect.sync(() => ++count),
            get: Effect.sync(() => count),
          };
        }),
        () =>
          Effect.sync(() => {
            layerState.finalizers += 1;
          }),
      ),
    ),
  );

  const derivedLayer = yield* Ballast.layer(
    Layer.effect(
      Derived,
      Effect.gen(function* () {
        const counter = yield* Counter;
        return { counterId: counter.id };
      }),
    ).pipe(Layer.provide(counterLayer)),
  );

  yield* Ballast.run(
    Effect.gen(function* () {
      const counter = yield* Counter;
      const derived = yield* Derived;
      layerState.seenIds.push(counter.id);
      layerState.derivedCounterIds.push(derived.counterId);
      layerState.counts.push(yield* counter.inc);
    }).pipe(Effect.provide(Layer.merge(counterLayer, derivedLayer))),
  );

  yield* Ballast.run(
    sceneChanged
      .forEach(() =>
        Effect.gen(function* () {
          const counter = yield* Counter;
          const derived = yield* Derived;
          const history = yield* sceneChanged.list();
          const span = yield* Effect.currentSpan;
          layerState.seenIds.push(counter.id);
          layerState.derivedCounterIds.push(derived.counterId);
          layerState.counts.push(yield* counter.inc);
          layerState.historyLengths.push(history.length);
          layerState.spanNames.push(span.name);
          layerState.spanIds.push(span.spanId);
        }),
      )
      .pipe(Effect.provide(Layer.merge(counterLayer, derivedLayer))),
  );

  yield* Ballast.run(
    sceneChanged.forEach(
      (stream) =>
        stream.pipe(
          Stream.filter((event) => event.sceneName === "BRB"),
          Stream.map((event) => `scene:${event.sceneName}`),
        ),
      (label) =>
        Effect.gen(function* () {
          const span = yield* Effect.currentSpan;
          layerState.filteredScenes.push(label);
          layerState.filteredSpanNames.push(span.name);
        }),
    ),
  );
});