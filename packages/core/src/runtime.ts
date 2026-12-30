import { Context, Effect } from "effect";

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

export const makeRuntime = (capabilities: ReadonlyMap<string, unknown>): RuntimeService => ({
  get: <A>(key: RuntimeKey<A>): Effect.Effect<A> =>
    capabilities.has(key.key)
      ? Effect.succeed(capabilities.get(key.key) as A)
      : Effect.die(new Error(`Missing runtime capability "${key.key}"`)),
});
