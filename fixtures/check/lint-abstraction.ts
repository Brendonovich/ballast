import { Effect, Ref, SubscriptionRef } from "effect";

export let counter = 0;

export function readRef(ref: Ref.Ref<number>) {
  return ref;
}

export function readState(state: SubscriptionRef.SubscriptionRef<string>) {
  return state;
}

export function startRuntime(program: Effect.Effect<void>) {
  return Effect.runPromise(program);
}

export function moduleGen() {
  return Effect.gen(function* () {
    return 1;
  });
}

export const moduleGenArrow = () =>
  Effect.gen(function* () {
    return 2;
  });
