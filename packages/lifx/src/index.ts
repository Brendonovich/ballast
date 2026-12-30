import { resourceDependencyRequirement, resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { BulbState, BulbTarget, LifxBulbDriver, SetOptions } from "./driver.ts";
import type { LifxError, SetOutcome } from "./errors.ts";
import {
  lifxBulbKind,
  lifxBulbResource,
  lifxSocketKind,
  lifxSocketResource,
} from "./resource.ts";

export { Color } from "./color.ts";
export type { ColorInput, Hsbk } from "./color.ts";
export type { BulbState, BulbTarget, SetOptions } from "./driver.ts";
export { ballastPackage, lifxPackage } from "./catalog.ts";
export {
  LifxUnreachable,
  LifxInvalidRequest,
  LifxProtocolError,
  LifxUnavailable,
  LifxUnknownBulb,
  type LifxError,
  type SetOutcome,
} from "./errors.ts";
export {
  lifxBulbKind,
  lifxBulbResource,
  lifxResources,
  lifxSocketKind,
  lifxSocketResource,
  LifxBulbConfigSchema,
  LifxSocketConfigSchema,
  makeLifxSocketResource,
  type LifxBulbConfig,
  type LifxSocketConfig,
} from "./resource.ts";

declare const lifxSocketHandleBrand: unique symbol;

/** A declared LIFX socket. Pass it to one or more bulb declarations. */
export interface LifxSocketHandle {
  readonly id: string;
  readonly kind: typeof lifxSocketKind;
  readonly [lifxSocketHandleBrand]: true;
}

/** A declared bulb. Every method is runtime-only; the plan phase only records the resource. */
export interface LifxBulbHandle {
  readonly id: string;
  readonly name: string;
  readonly get: () => Effect.Effect<BulbState, LifxError, Runtime>;
  /**
   * Send a power and/or colour target to the bulb.
   *
   * Resolves once the bulb acknowledges the packets (and, with
   * `wait: "transition"`, once the requested fade duration has elapsed). It
   * returns before the change is known to be complete: a `get()` immediately
   * after `set()` may still return the previous state while the bulb applies
   * it. Allow a short settle delay or poll if you need confirmed readback.
   */
  readonly set: (
    target: BulbTarget,
    options?: SetOptions,
  ) => Effect.Effect<SetOutcome, LifxError, Runtime>;
}

const declareSocket = (
  id: string,
): Effect.Effect<LifxSocketHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: lifxSocketKind, id }, lifxSocketResource);
    return { id, kind: lifxSocketKind } as LifxSocketHandle;
  });

const declareBulb = (
  id: string,
  options: { readonly socket: LifxSocketHandle },
): Effect.Effect<LifxBulbHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: lifxBulbKind, id }, lifxBulbResource);
    yield* host.addRequirement(
      id,
      resourceDependencyRequirement({
        id: options.socket.id,
        kind: options.socket.kind,
      }),
    );
    const driver = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<LifxBulbDriver>(id)),
      ),
    );
    return {
      id,
      name: id,
      get: () => driver.pipe(Effect.flatMap((service) => service.get())),
      set: (target, setOptions) =>
        driver.pipe(Effect.flatMap((service) => service.set(target, setOptions))),
    };
  });

export const LIFX = {
  /** Declare a shared UDP socket resource. It needs no config entry. */
  Socket: declareSocket,
  /** Declare a bulb resource that sends through a declared socket. */
  Bulb: declareBulb,
} as const;
