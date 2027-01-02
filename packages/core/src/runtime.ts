import { Context, Deferred, Effect } from "effect";

export interface RuntimeKey<A> {
  readonly key: string;
  readonly _value?: A;
}

export const runtimeKey = <A>(key: string): RuntimeKey<A> => ({ key });

export interface RuntimeService {
  readonly get: <A>(key: RuntimeKey<A>) => Effect.Effect<A>;
}

/** General runtime capability registry. Plan does not provide it; live resources exist only at runtime. */
const RuntimeBase: Context.ServiceClass<Runtime, "ballast-2/Runtime", RuntimeService> = Context.Service<Runtime, RuntimeService>()("ballast-2/Runtime");
export class Runtime extends RuntimeBase {}

export const makeRuntime = (
  capabilities: ReadonlyMap<string, unknown>,
  pending: ReadonlyMap<string, Deferred.Deferred<unknown, never>> = new Map(),
): RuntimeService => ({
  get: <A>(key: RuntimeKey<A>): Effect.Effect<A> =>
    Effect.gen(function* () {
      if (capabilities.has(key.key)) return capabilities.get(key.key) as A;
      const waiting = pending.get(key.key);
      if (waiting !== undefined) return (yield* Deferred.await(waiting)) as A;
      return yield* Effect.die(new Error(`Missing runtime capability "${key.key}"`));
    }),
});
