import { Context, Effect, PubSub, Ref, Stream } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import type { ApiDeclarationError, ApiStart } from "./api.ts";
import type {
  ApiManifest,
  ArtifactManifest,
  StoreManifest,
  UnresolvedManifest,
} from "./manifest.ts";
import type { ResourceDeclaration, ResourceDefinition } from "./resource.ts";
import { Runtime, type RuntimeKey } from "./runtime.ts";
import type { StoreHost } from "./store.ts";

/** Services supplied to the returned runtime program and subscription producers. */
export type ScriptRuntimeServices =
  | Runtime
  | Socket.WebSocketConstructor
  | StoreHost
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner;

/** The single Effect whose completion determines the runtime lifetime. */
export type ScriptProgram = Effect.Effect<unknown, any, ScriptRuntimeServices>;

export interface SubscriptionOptions {
  /** Stable identifier for this subscription. */
  readonly id: string;
  /** Optional human-readable label for UI rendering. */
  readonly display?: string;
}

export interface SubscriptionRuntime<Event> {
  readonly pubsub: PubSub.PubSub<Event>;
  readonly history: Ref.Ref<readonly Event[]>;
}

export type SubscriptionProducer<Event> = (
  publish: (event: Event) => Effect.Effect<void>,
) => Effect.Effect<void, any, ScriptRuntimeServices>;

export interface EventSubscription<Event> {
  /** Stable identifier for this subscription. */
  readonly id: string;
  /** Optional human-readable label for UI rendering. */
  readonly display?: string;
  /** Events received so far by this subscription during this runtime session. */
  readonly list: () => Effect.Effect<readonly Event[], never, Runtime>;
  /**
   * Run a handler for every event received by this subscription, wrapping each
   * invocation in a per-event tracing span. Optionally pass a stream transform
   * `(stream) => ...` to filter, map, debounce, or group events before handling.
   */
  readonly forEach: {
    <E, R>(
      handler: (event: Event) => Effect.Effect<void, E, R>,
    ): Effect.Effect<void, E, R | Runtime>;
    <B, E1, E2, R2>(
      transform: (stream: Stream.Stream<Event>) => Stream.Stream<B, E1>,
      handler: (item: B) => Effect.Effect<void, E2, R2>,
    ): Effect.Effect<void, E1 | E2, R2 | Runtime>;
  };
}

export interface ScriptHostService {
  /** Whether init is collecting declarations (plan/preflight) or preparing a run. */
  readonly phase: "plan" | "runtime";
  readonly declare: (
    declaration: ResourceDeclaration,
    definition?: ResourceDefinition<any, any>,
  ) => Effect.Effect<void>;
  /** Record an integration-defined capability requirement for a declared resource. */
  readonly addRequirement: (resourceId: string, requirement: unknown) => Effect.Effect<void>;
  readonly declareArtifact: (artifact: ArtifactManifest) => Effect.Effect<void>;
  readonly declareApi: (api: ApiManifest) => Effect.Effect<void, ApiDeclarationError>;
  readonly registerApi: (start: ApiStart) => Effect.Effect<void, ApiDeclarationError>;
  readonly declareStore: (store: StoreManifest) => Effect.Effect<void>;
  readonly unresolved: (entry: UnresolvedManifest) => Effect.Effect<void>;
  readonly registerSubscription: <Event>(
    producer: SubscriptionProducer<Event>,
    options: SubscriptionOptions,
    attributes?: Readonly<Record<string, string>>,
  ) => Effect.Effect<RuntimeKey<SubscriptionRuntime<Event>>>;
}

const ScriptHostBase: Context.ServiceClass<ScriptHost, "ballast-2/ScriptHost", ScriptHostService> = Context.Service<ScriptHost, ScriptHostService>()("ballast-2/ScriptHost");
export class ScriptHost extends ScriptHostBase {}

export type Script = Effect.Effect<ScriptProgram, any, ScriptHost>;

/** The type a project entry can `satisfies` to check both phases. */
export type Project<E = never> = Effect.Effect<ScriptProgram, E, ScriptHost>;

/**
 * Init declares resources, subscriptions, APIs, artifacts and stores. Return
 * one runtime Effect; plan/preflight inspect declarations but never execute it.
 * Provide shared layers once around that whole Effect. Declaration-only
 * projects return Effect.void.
 */
export function script<Eff extends Effect.Effect<any, any, ScriptHost>, A extends ScriptProgram>(
  init: () => Generator<Eff, A, never>,
): Effect.Effect<A, Effect.Error<Eff>, ScriptHost>;
export function script<Eff extends Script>(effect: Eff): Eff;
export function script(input: unknown): unknown {
  return typeof input === "function"
    ? Effect.gen(input as () => Generator<Effect.Effect<any, any, any>, unknown, never>)
    : input;
}

/**
 * Register an event subscription producer with ScriptHost and return a handle
 * exposing `.list()` and traced `.forEach(...)`.
 */
export const makeSubscription = <Event>(
  options: SubscriptionOptions,
  producer: SubscriptionProducer<Event>,
  attributes?: Readonly<Record<string, string>>,
): Effect.Effect<EventSubscription<Event>, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    const key = yield* host.registerSubscription(producer, options, attributes);

    const getState = Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key)));

    const list = (): Effect.Effect<readonly Event[], never, Runtime> =>
      getState.pipe(Effect.flatMap((state) => Ref.get(state.history)));

    const spanAttributes: Record<string, string> = {
      "ballast.subscription.id": options.id,
      ...(options.display === undefined ? {} : { "ballast.subscription.display": options.display }),
      ...attributes,
    };

    function forEach<E, R>(
      handler: (event: Event) => Effect.Effect<void, E, R>,
    ): Effect.Effect<void, E, R | Runtime>;
    function forEach<B, E1, E2, R2>(
      transform: (stream: Stream.Stream<Event>) => Stream.Stream<B, E1>,
      handler: (item: B) => Effect.Effect<void, E2, R2>,
    ): Effect.Effect<void, E1 | E2, R2 | Runtime>;
    function forEach(
      first:
        | ((event: Event) => Effect.Effect<void, any, any>)
        | ((stream: Stream.Stream<Event>) => Stream.Stream<any, any>),
      second?: (item: any) => Effect.Effect<void, any, any>,
    ): Effect.Effect<void, any, any> {
      return getState.pipe(
        Effect.flatMap((state) => {
          const base = Stream.fromPubSub(state.pubsub);
          const target =
            second === undefined
              ? base
              : (first as (stream: Stream.Stream<Event>) => Stream.Stream<any, any>)(base);
          const handler =
            second === undefined
              ? (first as (event: Event) => Effect.Effect<void, any, any>)
              : second;
          return Stream.runForEach(target, (item) =>
            handler(item).pipe(
              Effect.withSpan(`subscription:${options.id}`, {
                root: true,
                attributes: spanAttributes,
              }),
            ),
          );
        }),
      );
    }

    return {
      id: options.id,
      ...(options.display === undefined ? {} : { display: options.display }),
      list,
      forEach,
    };
  });