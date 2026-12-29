import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import { Socket } from "effect/socket";
import type { ApiDeclarationError, ApiStart } from "./api.ts";
import type {
  ApiManifest,
  ArtifactManifest,
  StoreManifest,
  UnresolvedManifest,
} from "./manifest.ts";
import type { ResourceDeclaration } from "./resource.ts";
import { Runtime, type RuntimeKey } from "./runtime.ts";

/** Services the Ballast runtime provides to script handlers, layers and subscriptions. */
export type ScriptRuntimeServices = Runtime | Socket.WebSocketConstructor;

export type ScriptHandler = () => Effect.Effect<void, any, ScriptRuntimeServices>;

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
  readonly declare: (declaration: ResourceDeclaration) => Effect.Effect<void>;
  /** Record an integration-defined capability requirement for a declared resource. */
  readonly addRequirement: (resourceId: string, requirement: unknown) => Effect.Effect<void>;
  readonly declareArtifact: (artifact: ArtifactManifest) => Effect.Effect<void>;
  readonly declareApi: (api: ApiManifest) => Effect.Effect<void, ApiDeclarationError>;
  readonly registerApi: (start: ApiStart) => Effect.Effect<void, ApiDeclarationError>;
  readonly declareStore: (store: StoreManifest) => Effect.Effect<void>;
  readonly unresolved: (entry: UnresolvedManifest) => Effect.Effect<void>;
  readonly registerRun: (handler: ScriptHandler) => Effect.Effect<void>;
  readonly registerSubscription: <Event>(
    producer: SubscriptionProducer<Event>,
    options: SubscriptionOptions,
    attributes?: Readonly<Record<string, string>>,
  ) => Effect.Effect<RuntimeKey<SubscriptionRuntime<Event>>>;
  readonly registerLayer: (
    layer: Layer.Layer<any, any, ScriptRuntimeServices>,
  ) => Effect.Effect<RuntimeKey<Context.Context<any>>>;
}

export class ScriptHost extends Context.Service<ScriptHost, ScriptHostService>()("ballast-2/ScriptHost") {}

export type Script = Effect.Effect<any, any, ScriptHost>;

/** The type a project entry can `satisfies` to reject runtime-only reads in init. */
export type Project<E = never> = Effect.Effect<void, E, ScriptHost>;

export function script<Eff extends Effect.Effect<any, any, ScriptHost>, A>(
  program: () => Generator<Eff, A, never>,
): Effect.Effect<A, Effect.Error<Eff>, ScriptHost>;
export function script<Eff extends Effect.Effect<any, any, ScriptHost>>(effect: Eff): Eff;
export function script(input: unknown): unknown {
  return typeof input === "function"
    ? Effect.gen(input as () => Generator<Effect.Effect<any, any, any>, unknown, never>)
    : input;
}

/** Register a runtime handler. Its runtime service requirements are supplied only when runtime executes it. */
export const run = <E, R extends ScriptRuntimeServices>(
  handler: Effect.Effect<void, E, R>,
): Effect.Effect<void, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.registerRun(() => handler);
  });

/**
 * Register a runtime-scoped layer built once when the script starts.
 * The returned layer provides that single cached context to every handler that uses it.
 * Plan mode records nothing and never builds the layer.
 */
export const layer = <ROut, E>(
  input: Layer.Layer<ROut, E, ScriptRuntimeServices>,
): Effect.Effect<Layer.Layer<ROut, never, Runtime>, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    const key = (yield* host.registerLayer(input)) as RuntimeKey<Context.Context<ROut>>;
    return Layer.effectContext(
      Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key))),
    );
  });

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