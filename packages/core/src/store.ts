import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { StoreKind, StoreManifest } from "./manifest.ts";
import { Runtime } from "./runtime.ts";
import { captureSource, type DeclarationSource } from "./source.ts";
import { ScriptHost } from "./script.ts";

export interface StoreLoadSpec {
  readonly name: string;
  readonly kind: StoreKind;
  readonly initial?: number;
}

/**
 * Counter persistence boundary. The runner provides a host implementation;
 * `StoreHostMemory` is the default for tests and ephemeral runs.
 */
export interface StoreHostService {
  readonly load: (spec: StoreLoadSpec) => Effect.Effect<unknown>;
  readonly setCounter: (name: string, value: number) => Effect.Effect<number>;
  readonly increment: (name: string, by: number, initial: number) => Effect.Effect<number>;
}

const StoreHostBase: Context.ServiceClass<StoreHost, "Ballast/StoreHost", StoreHostService> = Context.Service<StoreHost, StoreHostService>()("Ballast/StoreHost");
export class StoreHost extends StoreHostBase {}

const requireRuntime = Effect.service(Runtime).pipe(Effect.asVoid);

const decodeCounter = (value: unknown, fallback: number): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return fallback;
};

export interface Counter {
  readonly name: string;
  readonly get: Effect.Effect<number, never, Runtime>;
  readonly increment: (by?: number) => Effect.Effect<number, never, Runtime>;
  readonly reset: Effect.Effect<number, never, Runtime>;
}

const counterManifest = (
  name: string,
  initial: number,
  source: DeclarationSource | undefined,
): StoreManifest => ({
  name,
  kind: "counter",
  initial,
  ...(source === undefined ? {} : { source }),
});

const neverDuringInit = (message: string): Effect.Effect<never, never, Runtime> =>
  Effect.die(new Error(message));

const planCounter = (name: string): Counter => ({
  name,
  get: neverDuringInit("counter.get was read during init"),
  increment: () => neverDuringInit("counter.increment was read during init"),
  reset: neverDuringInit("counter.reset was read during init"),
});

const missingStoreHost = () =>
  Effect.die(
    new Error("Ballast.Store was used without a StoreHost service in script init"),
  );

const runtimeCounter = (
  name: string,
  initial: number,
  load: StoreLoadSpec,
  hostOption: Option.Option<StoreHostService>,
): Counter => {
  const withHost = <A>(
    use: (host: StoreHostService) => Effect.Effect<A>,
  ): Effect.Effect<A, never, Runtime> =>
    Effect.flatMap(requireRuntime, () =>
      Option.match(hostOption, {
        onNone: () => missingStoreHost() as Effect.Effect<A>,
        onSome: use,
      }),
    );
  const get: Effect.Effect<number, never, Runtime> = withHost((host) =>
    Effect.map(host.load(load), (value) => decodeCounter(value, initial)),
  );
  const increment = (by = 1): Effect.Effect<number, never, Runtime> =>
    withHost((host) => host.increment(name, by, initial));
  const reset: Effect.Effect<number, never, Runtime> = withHost((host) =>
    host.setCounter(name, initial),
  );
  return { name, get, increment, reset };
};

/**
 * Declare a durable counter. Declaration is init-safe; reading or incrementing
 * it requires `Ballast.Runtime`.
 */
export const counter = (
  name: string,
  options: CounterOptions = {},
): Effect.Effect<Counter, never, ScriptHost> => {
  const source = captureSource(2);
  const initial = options.initial ?? 0;
  const manifest = counterManifest(name, initial, source);
  const load: StoreLoadSpec = { name, kind: "counter", initial };
  return Effect.gen(function* () {
    const host = yield* ScriptHost;
    const storeHost = yield* Effect.serviceOption(StoreHost);
    yield* host.declareStore(manifest);
    return host.phase === "plan"
      ? planCounter(name)
      : runtimeCounter(name, initial, load, storeHost);
  });
};

export interface CounterOptions {
  readonly initial?: number;
}

/** Create an in-memory store host. Used by tests and by default in `runScript`. */
export const makeStoreHostMemory = (): StoreHostService => {
  const counters = new Map<string, number>();
  return {
    load: (spec) =>
      Effect.succeed(counters.get(spec.name) ?? spec.initial ?? 0),
    setCounter: (name, value) =>
      Effect.sync(() => {
        counters.set(name, value);
        return value;
      }),
    increment: (name, by, initial) =>
      Effect.sync(() => {
        const next = (counters.get(name) ?? initial) + by;
        counters.set(name, next);
        return next;
      }),
  };
};

/** In-memory host layer for tests and `ballast run`. */
export const StoreHostMemory: Layer.Layer<StoreHost> = Layer.sync(StoreHost, makeStoreHostMemory);
