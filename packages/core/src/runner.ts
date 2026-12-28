import { Cause, Context, Effect, Exit, Layer, Path, PubSub, Ref, Schema } from "effect";
import {
  configFileSchema,
  configSchemaMetadata,
  resolveConfigEnv,
  resourceId,
  type ConfigSchemaDocument,
  type ResourceConnectContext,
  type ResourceDeclaration,
  type ResourceDefinition,
} from "./resource.ts";
import {
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  errorMessage,
  type RunObserver,
} from "./observer.ts";
import { makeRuntime, Runtime, runtimeKey, type RuntimeKey } from "./runtime.ts";
import {
  ScriptHost,
  type Script,
  type ScriptHandler,
  type SubscriptionOptions,
  type SubscriptionProducer,
  type SubscriptionRuntime,
} from "./script.ts";

export interface ManifestDeclaration extends ResourceDeclaration {
  readonly configSchema: ConfigSchemaDocument;
  readonly requirements: ReadonlyArray<unknown>;
}

export interface Manifest {
  readonly declarations: readonly ManifestDeclaration[];
  /** Combined JSON Schema for the config file, keyed by globally unique resource id. */
  readonly configSchema: Record<string, unknown>;
}

export interface RunScriptOptions {
  readonly validateOnly?: boolean;
  /** Optional observer for UI rendering of resources, logs, and subscription events. */
  readonly observer?: RunObserver;
}

const causeMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.prettyErrors(cause)[0];
  return error?.message ?? Cause.pretty(cause);
};

export const loadScript = (
  scriptPath: string,
): Effect.Effect<Script, Error, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const url = yield* path
      .toFileUrl(path.resolve(scriptPath))
      .pipe(Effect.mapError((error) => new Error(error.message)));
    return yield* Effect.tryPromise({
      try: async () => {
        const module = (await import(url.href)) as { default?: unknown };
        if (!Effect.isEffect(module.default)) {
          throw new Error(`Script "${scriptPath}" must default-export Ballast.script(...)`);
        }
        return module.default as Script;
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
  });

const definitionsByKind = (resources: readonly ResourceDefinition<any, any>[]) =>
  new Map(resources.map((definition) => [definition.kind, definition]));

/** Record a declaration, rejecting an id already used by a different resource kind. */
const declareResource = (
  declarations: ResourceDeclaration[],
  declaration: ResourceDeclaration,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const existing = declarations.find((item) => resourceId(item) === resourceId(declaration));
    if (existing !== undefined) {
      if (existing.kind !== declaration.kind) {
        return yield* Effect.die(
          new Error(
            `Resource id "${resourceId(declaration)}" is already used by a "${existing.kind}" resource`,
          ),
        );
      }
      return;
    }
    declarations.push(declaration);
  });

/** Evaluate a script in plan mode: collect declarations only, never connect or run handlers. */
export const planScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
): Effect.Effect<Manifest, unknown, Path.Path> =>
  Effect.gen(function* () {
    const script = yield* loadScript(path);
    const declarations: ResourceDeclaration[] = [];
    const requirements = new Map<string, unknown[]>();
    const definitions = definitionsByKind(resources);

    let layerCount = 0;
    let subscriptionCount = 0;
    const host = Layer.succeed(ScriptHost, {
      declare: (declaration) => declareResource(declarations, declaration),
      addRequirement: (id, requirement) =>
        Effect.sync(() => {
          const list = requirements.get(id) ?? [];
          list.push(requirement);
          requirements.set(id, list);
        }),
      registerRun: () => Effect.void,
      registerSubscription: <Event>(_producer: SubscriptionProducer<Event>, options: SubscriptionOptions) =>
        Effect.sync(() =>
          runtimeKey<SubscriptionRuntime<Event>>(`subscription:${options.id}:${subscriptionCount++}`),
        ),
      registerLayer: () =>
        Effect.sync(() => runtimeKey<Context.Context<any>>(`layer:${layerCount++}`)),
    });

    yield* Effect.provide(script, host);

    const manifest: ManifestDeclaration[] = [];
    for (const declaration of declarations) {
      const definition = definitions.get(declaration.kind);
      if (definition === undefined) {
        return yield* Effect.fail(new Error(`Unknown resource kind "${declaration.kind}"`));
      }
      manifest.push({
        id: resourceId(declaration),
        kind: declaration.kind,
        configSchema: configSchemaMetadata(definition),
        requirements: requirements.get(resourceId(declaration)) ?? [],
      });
    }
    return { declarations: manifest, configSchema: configFileSchema(manifest) };
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Evaluate a script in runtime mode: validate all configs, connect resources, then run handlers. */
export const runScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
  options: RunScriptOptions = {},
): Effect.Effect<void, unknown, Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const script = yield* loadScript(path);
      const declarations: ResourceDeclaration[] = [];
      const requirements = new Map<string, unknown[]>();
      const handlers: ScriptHandler[] = [];
      const subscriptions: Array<{
        key: RuntimeKey<SubscriptionRuntime<any>>;
        producer: SubscriptionProducer<any>;
        options: SubscriptionOptions;
        attributes: Readonly<Record<string, string>> | undefined;
      }> = [];
      const layers: Array<{
        key: RuntimeKey<Context.Context<any>>;
        layer: Layer.Layer<any, any, Runtime>;
      }> = [];
      const definitions = definitionsByKind(resources);

      const host = Layer.succeed(ScriptHost, {
        declare: (declaration) => declareResource(declarations, declaration),
        addRequirement: (id, requirement) =>
          Effect.sync(() => {
            const list = requirements.get(id) ?? [];
            list.push(requirement);
            requirements.set(id, list);
          }),
        registerRun: (handler) => Effect.sync(() => handlers.push(handler)),
        registerSubscription: <Event>(
          producer: SubscriptionProducer<Event>,
          options: SubscriptionOptions,
          attributes?: Readonly<Record<string, string>>,
        ) =>
          Effect.sync(() => {
            const key = runtimeKey<SubscriptionRuntime<Event>>(
              `subscription:${options.id}:${subscriptions.length}`,
            );
            subscriptions.push({ key, producer, options, attributes });
            return key;
          }),
        registerLayer: (layer) =>
          Effect.sync(() => {
            const key = runtimeKey<Context.Context<any>>(`layer:${layers.length}`);
            layers.push({ key, layer });
            return key;
          }),
      });

      yield* Effect.provide(script, host);

      const observer = options.observer;
      observer?.resourcesDeclared?.(
        declarations.map((declaration) => ({
          id: resourceId(declaration),
          kind: declaration.kind,
        })),
      );
      observer?.subscriptionsDeclared?.(
        subscriptions.map((subscription) => {
          const type = subscription.attributes?.["ballast.event.type"];
          return {
            id: subscription.options.id,
            ...(subscription.options.display === undefined
              ? {}
              : { display: subscription.options.display }),
            ...(type === undefined ? {} : { type }),
          };
        }),
      );

      if (!isRecord(config)) {
        return yield* Effect.fail(
          new Error("Config file must contain a JSON object keyed by resource id"),
        );
      }

      // Validate every declared resource before opening any connection.
      const validated: Array<{
        id: string;
        definition: ResourceDefinition<any, any>;
        value: unknown;
        requirements: ReadonlyArray<unknown>;
      }> = [];
      for (const declaration of declarations) {
        const id = resourceId(declaration);
        const definition = definitions.get(declaration.kind);
        if (definition === undefined) {
          const message = `Unknown resource kind "${declaration.kind}"`;
          observer?.resourceChanged?.(id, "failed", message);
          return yield* Effect.fail(new Error(message));
        }
        if (!(id in config)) {
          const message = `Missing config for resource "${id}"`;
          observer?.resourceChanged?.(id, "failed", message);
          return yield* Effect.fail(new Error(message));
        }
        const value = yield* resolveConfigEnv(config[id], id).pipe(
          Effect.flatMap((resolved) =>
            Schema.decodeUnknownEffect(definition.config)(resolved),
          ),
          Effect.mapError(
            (error) => new Error(`Invalid config for resource "${id}": ${error.message}`),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => observer?.resourceChanged?.(id, "failed", error.message)),
          ),
        );
        validated.push({
          id,
          definition,
          value,
          requirements: requirements.get(id) ?? [],
        });
      }

      // Run every resource's preflight validation before opening any connection.
      for (const item of validated) {
        if (item.definition.validate !== undefined) {
          yield* item.definition.validate(item.value, item.requirements).pipe(
            Effect.annotateLogs({ [ballastResourceAnnotation]: item.id }),
            Effect.mapError((error) =>
              new Error(
                `Preflight validation failed for resource "${item.id}": ` +
                  errorMessage(error),
              ),
            ),
            Effect.tapError((error) =>
              Effect.sync(() => observer?.resourceChanged?.(item.id, "failed", error.message)),
            ),
          );
        }
      }

      if (options.validateOnly === true) return;

      const capabilities = new Map<string, unknown>();
      for (const item of validated) {
        observer?.resourceChanged?.(item.id, "connecting");
        let connected = false;
        // Registered before connect so its finalizer runs after the resource's
        // own scoped cleanup closes the connection.
        if (observer !== undefined) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (connected) observer.resourceChanged?.(item.id, "disconnected");
            }),
          );
        }
        const connectContext: ResourceConnectContext = {
          id: item.id,
          reportStatus: (status, detail) => {
            if (detail === undefined) observer?.resourceChanged?.(item.id, status);
            else observer?.resourceChanged?.(item.id, status, detail);
          },
        };
        const capability = yield* item.definition.connect(item.value, connectContext).pipe(
          Effect.annotateLogs({ [ballastResourceAnnotation]: item.id }),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit)) {
                connected = true;
                observer?.resourceChanged?.(item.id, "connected");
              } else if (!Cause.hasInterruptsOnly(exit.cause)) {
                observer?.resourceChanged?.(item.id, "failed", causeMessage(exit.cause));
              }
            }),
          ),
        );
        capabilities.set(item.id, capability);
      }

      const subscriptionRunners: Array<Effect.Effect<void, any, Runtime>> = [];
      for (const subscription of subscriptions) {
        const pubsub = yield* PubSub.unbounded<unknown>();
        yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));
        const history = yield* Ref.make<readonly unknown[]>([]);
        capabilities.set(subscription.key.key, { pubsub, history });
        const subscriptionId = subscription.options.id;
        const publish = (event: unknown): Effect.Effect<void> =>
          Ref.update(history, (items) => [...items, event]).pipe(
            Effect.andThen(
              Effect.sync(() => observer?.subscriptionEvent?.(subscriptionId, event)),
            ),
            Effect.andThen(PubSub.publish(pubsub, event)),
            Effect.asVoid,
          );
        subscriptionRunners.push(
          Effect.gen(function* () {
            yield* Effect.sync(() => observer?.subscriptionChanged?.(subscriptionId, "active"));
            yield* subscription.producer(publish);
          }).pipe(
            Effect.annotateLogs({
              [ballastSubscriptionAnnotation]: subscriptionId,
            }),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (
                  Exit.isFailure(exit) &&
                  !Cause.hasInterruptsOnly(exit.cause)
                ) {
                  observer?.subscriptionChanged?.(
                    subscriptionId,
                    "failed",
                    causeMessage(exit.cause),
                  );
                }
              }),
            ),
          ),
        );
      }

      const runtime = makeRuntime(capabilities);
      for (const registered of layers) {
        const context = yield* Layer.build(registered.layer).pipe(
          Effect.provideService(Runtime, runtime),
        );
        capabilities.set(registered.key.key, context);
      }

      yield* Effect.all(
        [
          ...handlers.map((handler) => Effect.provideService(handler(), Runtime, runtime)),
          ...subscriptionRunners.map((runner) => Effect.provideService(runner, Runtime, runtime)),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );

export interface PreflightResourceResult {
  readonly id: string;
  readonly kind: string;
  readonly ok: boolean;
  readonly error?: string;
}

export type PreflightReport = ReadonlyArray<PreflightResourceResult>;

/** Validate the script's config and run preflight checks for every resource without connecting. */
export const preflightScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
): Effect.Effect<PreflightReport, unknown, Path.Path> =>
  Effect.gen(function* () {
    const script = yield* loadScript(path);
    const declarations: ResourceDeclaration[] = [];
    const requirements = new Map<string, unknown[]>();
    const definitions = definitionsByKind(resources);

    let layerCount = 0;
    let subscriptionCount = 0;
    const host = Layer.succeed(ScriptHost, {
      declare: (declaration) => declareResource(declarations, declaration),
      addRequirement: (id, requirement) =>
        Effect.sync(() => {
          const list = requirements.get(id) ?? [];
          list.push(requirement);
          requirements.set(id, list);
        }),
      registerRun: () => Effect.void,
      registerSubscription: <Event>(_producer: SubscriptionProducer<Event>, options: SubscriptionOptions) =>
        Effect.sync(() =>
          runtimeKey<SubscriptionRuntime<Event>>(`subscription:${options.id}:${subscriptionCount++}`),
        ),
      registerLayer: () =>
        Effect.sync(() => runtimeKey<Context.Context<any>>(`layer:${layerCount++}`)),
    });

    yield* Effect.provide(script, host);

    if (!isRecord(config)) {
      return yield* Effect.fail(
        new Error("Config file must contain a JSON object keyed by resource id"),
      );
    }

    const results: PreflightResourceResult[] = [];
    for (const declaration of declarations) {
      const id = resourceId(declaration);
      const kind = declaration.kind;
      const definition = definitions.get(kind);
      if (definition === undefined) {
        results.push({ id, kind, ok: false, error: `Unknown resource kind "${kind}"` });
        continue;
      }
      if (!(id in config)) {
        results.push({ id, kind, ok: false, error: "Missing config" });
        continue;
      }
      const run = Effect.gen(function* () {
        const value = yield* resolveConfigEnv(config[id], id).pipe(
          Effect.flatMap((resolved) =>
            Schema.decodeUnknownEffect(definition.config)(resolved),
          ),
          Effect.mapError((error) => new Error("Invalid config: " + error.message)),
        );
        if (definition.validate !== undefined) {
          yield* definition.validate(value, requirements.get(id) ?? []).pipe(
            Effect.mapError((error) =>
              error instanceof Error ? error : new Error(String(error)),
            ),
          );
        }
      });
      const result = yield* run.pipe(
        Effect.match({
          onFailure: (error): PreflightResourceResult => ({
            id,
            kind,
            ok: false,
            error: error.message,
          }),
          onSuccess: (): PreflightResourceResult => ({ id, kind, ok: true }),
        }),
      );
      results.push(result);
    }
    return results;
  });