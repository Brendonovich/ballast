import { mkdirSync } from "node:fs";
import type { MessagePort } from "node:worker_threads";
import { NodeChildProcessSpawner, NodeFileSystem, NodePath } from "@effect/platform-node";
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Path, PubSub, Ref, Schema, Scope } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import { withWindowsConsoleHidden } from "./child-process.ts";
import {
  collectCredentialFieldReferences,
  findCredentialDefinition,
  normalizeCredentialSource,
  resolveConfigCredentialFields,
  type CredentialCapability,
  type CredentialDefinition,
  type CredentialFields,
  type CredentialOAuthHost,
  type CredentialResourceUsage,
  type CredentialService,
  type CredentialTarget,
} from "./credential.ts";
import {
  configFileSchema,
  configSchemaMetadata,
  isResourceDependencyRequirement,
  RESOURCES_CONFIG_KEY,
  resolveConfigEnv,
  resourceId,
  type ConfigSchemaDocument,
  type ResourceConnectContext,
  type ResourceCredentialFieldReference,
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
  makeObservedWebSocketConstructorLayer,
  observeSocketServerCapability,
} from "./sockets.ts";
import {
  ScriptHost,
  type Script,
  type ScriptProgram,
  type ScriptRuntimeServices,
  type SubscriptionOptions,
  type SubscriptionProducer,
  type SubscriptionRuntime,
} from "./script.ts";
import { ApiDeclarationError, type ApiStart } from "./api.ts";
import { artifactPageUrl, swapArtifactHost, type ArtifactHost } from "./artifact.ts";
import type {
  ApiManifest,
  ArtifactManifest,
  StoreManifest,
  UnresolvedManifest,
} from "./manifest.ts";
import { makeStoreHostMemory, StoreHost, type StoreHostService } from "./store.ts";

export interface ManifestDeclaration extends ResourceDeclaration {
  readonly configSchema: ConfigSchemaDocument;
  readonly requirements: ReadonlyArray<unknown>;
  readonly configOptional?: boolean;
}

export interface Manifest {
  readonly declarations: readonly ManifestDeclaration[];
  /** Combined JSON Schema for the config file, with resource configs under "resources". */
  readonly configSchema: Record<string, unknown>;
  readonly artifacts?: ReadonlyArray<ArtifactManifest>;
  readonly api?: ApiManifest;
  readonly stores?: ReadonlyArray<StoreManifest>;
  readonly unresolved?: ReadonlyArray<UnresolvedManifest>;
}

export interface PlanScriptOptions {
  /** Credential providers available to the config file, e.g. Twitch's `twitch.tv`. */
  readonly credentials?: ReadonlyArray<CredentialDefinition<any, any>>;
  /** Stable artifact origin and read capability provided to init. */
  readonly artifactHost?: ArtifactHost;
}

export interface CredentialAuthorizationInfo {
  readonly id: string;
  /** Normalized OAuth domain or domain/subpath for the credential. */
  readonly oauth: string;
  /** Resources that reference this credential. */
  readonly resourceIds: ReadonlyArray<string>;
}

export type PreflightMode = "authorize" | "check";

export interface PreflightScriptOptions {
  /** `check` validates stored credentials locally without network requests or prompts. Defaults to `authorize`. */
  readonly mode?: PreflightMode;
  readonly credentials?: ReadonlyArray<CredentialDefinition<any, any>>;
  /** Host-provided OAuth flows, storage and prompts for credential providers. */
  readonly oauthHost?: CredentialOAuthHost;
  /** Stable artifact origin and read capability provided to init. */
  readonly artifactHost?: ArtifactHost;
  /** Called before interactive credential authorization, e.g. to wait for Enter. */
  readonly confirmCredentialAuthorization?: (
    info: CredentialAuthorizationInfo,
  ) => Effect.Effect<void, unknown>;
  /** Called when a preflight credential begins authorization (for progressive UIs). */
  readonly onCredentialStarted?: (info: CredentialAuthorizationInfo) => Effect.Effect<void, unknown>;
  /** Called when a preflight credential result is known (Ok or failed). */
  readonly onCredentialResult?: (result: PreflightCredentialResult) => Effect.Effect<void, unknown>;
}

export interface RunScriptOptions {
  readonly validateOnly?: boolean;
  /** Optional observer for UI rendering of resources, logs, and subscription events. */
  readonly observer?: RunObserver;
  /** Credential providers available to the config file, e.g. Twitch's `twitch.tv`. */
  readonly credentials?: ReadonlyArray<CredentialDefinition<any, any>>;
  /** Host-provided OAuth flows, storage and prompts for credential providers. */
  readonly oauthHost?: CredentialOAuthHost;
  /** Called before interactive credential authorization, e.g. to wait for Enter. */
  readonly confirmCredentialAuthorization?: (
    info: CredentialAuthorizationInfo,
  ) => Effect.Effect<void, unknown>;
  /** Stable artifact origin and read capability provided to init. */
  readonly artifactHost?: ArtifactHost;
  /** MessagePort for serving the project API to the artifact host. */
  readonly artifactPort?: MessagePort;
  /** Counter persistence host; defaults to in-memory. */
  readonly storeHost?: StoreHostService;
  /**
   * Root for per-resource persistent data directories. Defaults to
   * `<script directory>/.ballast/resources`.
   */
  readonly dataRoot?: string;
  /**
   * Abort the run on the first resource connection failure during startup.
   * Defaults to false: failed resources report the failure and retry in the
   * background while the rest of the script starts.
   */
  readonly failFast?: boolean;
  /** Delay between startup connection attempts. Defaults to one second. */
  readonly reconnectDelay?: Duration.Input;
}

const provideArtifactHost = <A, E, R>(
  host: ArtifactHost | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  host === undefined
    ? effect
    : Effect.acquireUseRelease(
        Effect.sync(() => swapArtifactHost(host)),
        () => effect,
        (previous) =>
          Effect.sync(() => {
            swapArtifactHost(previous);
          }),
      );

const CREDENTIALS_CONFIG_KEY = "credentials";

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

/** Reject invalid JS/untyped entries in every phase, before connecting resources. */
const initializeScript = (script: Script): Effect.Effect<ScriptProgram, unknown, ScriptHost> =>
  script.pipe(
    Effect.flatMap((program) =>
      Effect.isEffect(program)
        ? Effect.succeed(program)
        : Effect.fail(new Error(
            "Ballast.script initializer must return a runtime Effect; return Effect.void for declaration-only scripts",
          )),
    ),
  );

const definitionsByKind = (resources: readonly ResourceDefinition<any, any>[]) =>
  new Map(resources.map((definition) => [definition.kind, definition]));

const declareWithDefinition = (
  declarations: ResourceDeclaration[],
  definitions: Map<string, ResourceDefinition<any, any>>,
  declaration: ResourceDeclaration,
  definition: ResourceDefinition<any, any> | undefined,
): Effect.Effect<void> =>
  declareResource(declarations, declaration).pipe(
    Effect.tap(
      definition === undefined || definitions.has(declaration.kind)
        ? Effect.void
        : Effect.sync(() => {
            definitions.set(declaration.kind, definition);
          }),
    ),
  );

interface DependencyOrderItem {
  readonly id: string;
  readonly kind: string;
  readonly requirements: ReadonlyArray<unknown>;
}

/**
 * Resolve declared resource dependencies and return resources in connection
 * order: dependencies before dependents, preserving declaration order among
 * independent resources. Missing dependencies and cycles fail before any
 * connection is opened.
 */
const orderResourceDependencies = <A extends DependencyOrderItem>(
  items: ReadonlyArray<A>,
): Effect.Effect<ReadonlyArray<A>, Error> =>
  Effect.gen(function* () {
    const byId = new Map(items.map((item) => [item.id, item]));
    const dependencies = new Map<string, ReadonlyArray<string>>();
    for (const item of items) {
      const ids: string[] = [];
      for (const requirement of item.requirements) {
        if (!isResourceDependencyRequirement(requirement)) continue;
        const dependency = byId.get(requirement.id);
        if (dependency === undefined) {
          return yield* Effect.fail(
            new Error(
              `Resource "${item.id}" depends on undeclared resource "${requirement.id}"`,
            ),
          );
        }
        if (dependency.kind !== requirement.kind) {
          return yield* Effect.fail(
            new Error(
              `Resource "${item.id}" requires "${requirement.id}" to be a "${requirement.kind}" resource, but it is "${dependency.kind}"`,
            ),
          );
        }
        if (!ids.includes(requirement.id)) ids.push(requirement.id);
      }
      dependencies.set(item.id, ids);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const ordered: A[] = [];
    const visit = (item: A): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        if (visited.has(item.id)) return;
        if (visiting.has(item.id)) {
          return yield* Effect.fail(
            new Error(`Resource dependency cycle involving "${item.id}"`),
          );
        }
        visiting.add(item.id);
        for (const dependencyId of dependencies.get(item.id) ?? []) {
          yield* visit(byId.get(dependencyId)!);
        }
        visiting.delete(item.id);
        visited.add(item.id);
        ordered.push(item);
      });

    for (const item of items) yield* visit(item);
    return ordered;
  });

/** Record a declaration, rejecting an id already used by a different resource kind. */
const declareResource = (
  declarations: ResourceDeclaration[],
  declaration: ResourceDeclaration,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const id = resourceId(declaration);
    const existing = declarations.find((item) => resourceId(item) === id);
    if (existing !== undefined) {
      if (existing.kind !== declaration.kind) {
        return yield* Effect.die(
          new Error(
            `Resource id "${id}" is already used by a "${existing.kind}" resource`,
          ),
        );
      }
      return;
    }
    declarations.push(declaration);
  });

/** Evaluate a script in plan mode: collect declarations only, never connect or execute the returned program. */
export const planScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
  options: PlanScriptOptions = {},
): Effect.Effect<Manifest, unknown, Path.Path> =>
  Effect.gen(function* () {
    const script = yield* loadScript(path);
    const declarations: ResourceDeclaration[] = [];
    const requirements = new Map<string, unknown[]>();
    const definitions = definitionsByKind(resources);

    const artifacts: ArtifactManifest[] = [];
    const stores: StoreManifest[] = [];
    const unresolved: UnresolvedManifest[] = [];
    let api: ApiManifest | undefined;
    let subscriptionCount = 0;
    const host = Layer.succeed(ScriptHost, {
      phase: "plan",
      declare: (declaration, definition) =>
        declareWithDefinition(declarations, definitions, declaration, definition),
      addRequirement: (id, requirement) =>
        Effect.sync(() => {
          const list = requirements.get(id) ?? [];
          list.push(requirement);
          requirements.set(id, list);
        }),
      declareArtifact: (artifact) =>
        Effect.sync(() => {
          artifacts.push(artifact);
        }),
      declareApi: (next) =>
        Effect.gen(function* () {
          if (api !== undefined) return yield* Effect.fail(new ApiDeclarationError());
          api = next;
        }),
      registerApi: () => Effect.fail(new ApiDeclarationError()),
      declareStore: (store) =>
        Effect.sync(() => {
          if (!stores.some((item) => item.name === store.name)) stores.push(store);
        }),
      unresolved: (entry) =>
        Effect.sync(() => {
          unresolved.push(entry);
        }),
      registerSubscription: <Event>(_producer: SubscriptionProducer<Event>, options: SubscriptionOptions) =>
        Effect.sync(() =>
          runtimeKey<SubscriptionRuntime<Event>>(`subscription:${options.id}:${subscriptionCount++}`),
        ),
    });
    const hostLayer = Layer.mergeAll(
      host,
      Layer.succeed(StoreHost, makeStoreHostMemory()),
    );

    yield* provideArtifactHost(options.artifactHost, Effect.provide(initializeScript(script), hostLayer));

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
        ...(definition.configOptional === true ? { configOptional: true } : {}),
      });
    }
    yield* orderResourceDependencies(manifest);
    const pathService = yield* Path.Path;
    const projectRoot = pathService.dirname(pathService.resolve(path));
    const relativeSource = (
      source: { readonly file: string; readonly line: number; readonly column: number } | undefined,
    ) =>
      source === undefined
        ? undefined
        : {
            ...source,
            file: pathService.relative(projectRoot, source.file).split("\\").join("/"),
          };
    const mappedArtifacts = artifacts.map((artifact) => {
      const source = relativeSource(artifact.source);
      return source === undefined ? artifact : { ...artifact, source };
    });
    const mappedStores = stores.map((store) => {
      const source = relativeSource(store.source);
      return source === undefined ? store : { ...store, source };
    });
    const mappedApi =
      api === undefined
        ? undefined
        : (() => {
            const source = relativeSource(api.source);
            return source === undefined ? api : { ...api, source };
          })();
    return {
      declarations: manifest,
      configSchema: configFileSchema(manifest, options.credentials ?? []),
      ...(mappedArtifacts.length > 0 ? { artifacts: mappedArtifacts } : {}),
      ...(mappedApi === undefined ? {} : { api: mappedApi }),
      ...(mappedStores.length > 0 ? { stores: mappedStores } : {}),
      ...(unresolved.length > 0 ? { unresolved } : {}),
    };
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readResourceConfigs = (
  config: Record<string, unknown>,
): Effect.Effect<Record<string, unknown>, Error> =>
  Effect.gen(function* () {
    for (const key of Object.keys(config)) {
      if (
        key === "$schema" ||
        key === CREDENTIALS_CONFIG_KEY ||
        key === RESOURCES_CONFIG_KEY
      ) {
        continue;
      }
      return yield* Effect.fail(
        new Error(
          `Top-level config key "${key}" is not allowed; put resource configs under "${RESOURCES_CONFIG_KEY}"`,
        ),
      );
    }
    const resources = config[RESOURCES_CONFIG_KEY];
    if (resources === undefined) return {};
    if (!isRecord(resources)) {
      return yield* Effect.fail(
        new Error(`Config "${RESOURCES_CONFIG_KEY}" must be an object keyed by resource id`),
      );
    }
    return resources;
  });

interface ParsedCredentialConfig {
  readonly id: string;
  readonly oauth: string;
  readonly definition: CredentialDefinition<any, any>;
  readonly value: unknown;
}

interface PreparedCredential {
  readonly capability: CredentialCapability;
  readonly id: string;
  readonly oauth: string;
}

const isValidCredentialId = (id: string): boolean =>
  id.length > 0 && id.trim() === id && !/[{}]/.test(id);

const parseCredentialConfigs = (
  rawCredentials: unknown,
  definitions: ReadonlyArray<CredentialDefinition<any, any>>,
): Effect.Effect<Map<string, ParsedCredentialConfig>, Error> =>
  Effect.gen(function* () {
    const result = new Map<string, ParsedCredentialConfig>();
    if (rawCredentials === undefined) return result;
    if (!isRecord(rawCredentials)) {
      return yield* Effect.fail(
        new Error(`Config "${CREDENTIALS_CONFIG_KEY}" must be an object keyed by credential id`),
      );
    }
    for (const [id, raw] of Object.entries(rawCredentials)) {
      if (!isValidCredentialId(id)) {
        return yield* Effect.fail(new Error(`Invalid credential id "${id}"`));
      }
      const resolved = yield* resolveConfigEnv(raw, `${CREDENTIALS_CONFIG_KEY}.${id}`);
      if (!isRecord(resolved)) {
        return yield* Effect.fail(
          new Error(`Invalid credential "${id}": must be an object with an "oauth" field`),
        );
      }
      const rawOAuth = resolved.oauth;
      if (typeof rawOAuth !== "string" || rawOAuth.trim().length === 0) {
        return yield* Effect.fail(
          new Error(`Invalid credential "${id}": "oauth" must be a domain or URL string`),
        );
      }
      const oauth = normalizeCredentialSource(rawOAuth);
      if (oauth === undefined) {
        return yield* Effect.fail(
          new Error(`Invalid credential "${id}": invalid oauth "${rawOAuth}"`),
        );
      }
      const definition = findCredentialDefinition(definitions, oauth);
      if (definition === undefined) {
        return yield* Effect.fail(
          new Error(
            `No credential provider is registered for oauth "${rawOAuth}" (credential "${id}")`,
          ),
        );
      }
      const providerConfig = Object.fromEntries(
        Object.entries(resolved).filter(([key]) => key !== "oauth"),
      );
      const value = yield* Schema.decodeUnknownEffect(definition.config)(providerConfig).pipe(
        Effect.mapError(
          (error) => new Error(`Invalid credential "${id}": ${error.message}`),
        ),
      );
      result.set(id, { id, oauth, definition, value });
    }
    return result;
  });

const ensureCredentialConfig = (
  id: string,
  declared: Map<string, ParsedCredentialConfig>,
): Effect.Effect<ParsedCredentialConfig, Error> => {
  const existing = declared.get(id);
  if (existing !== undefined) return Effect.succeed(existing);
  return Effect.fail(
    new Error(`Credential "${id}" is not declared in the credentials config section`),
  );
};

interface CredentialUsage {
  readonly uses: Map<string, CredentialResourceUsage[]>;
  readonly fieldReferenceCount: number;
  readonly fieldReferencesByResource: Map<
    string,
    ReadonlyArray<ResourceCredentialFieldReference>
  >;
}

const addCredentialUse = (
  uses: Map<string, CredentialResourceUsage[]>,
  credentialId: string,
  usage: CredentialResourceUsage,
): void => {
  const list = uses.get(credentialId);
  if (list === undefined) {
    uses.set(credentialId, [usage]);
    return;
  }
  if (!list.some((item) => item.id === usage.id)) list.push(usage);
};

/** Discover credentials referenced by resource configs before config validation. */
const collectCredentialUsage = (
  resources: ReadonlyArray<{
    readonly id: string;
    readonly definition: ResourceDefinition<any, any>;
    readonly requirements: ReadonlyArray<unknown>;
    readonly rawConfig: unknown;
  }>,
): Effect.Effect<CredentialUsage, Error> =>
  Effect.gen(function* () {
    const uses = new Map<string, CredentialResourceUsage[]>();
    const fieldReferencesByResource = new Map<
      string,
      Array<ResourceCredentialFieldReference>
    >();
    let fieldReferenceCount = 0;
    for (const resource of resources) {
      const usage: CredentialResourceUsage = {
        id: resource.id,
        requirements: resource.requirements,
      };
      for (const credentialId of resource.definition.credentialRefs?.(resource.rawConfig) ?? []) {
        if (!isValidCredentialId(credentialId)) {
          return yield* Effect.fail(
            new Error(
              `Invalid credential id "${credentialId}" for resource "${resource.id}"`,
            ),
          );
        }
        addCredentialUse(uses, credentialId, usage);
      }
      const fieldReferences = yield* collectCredentialFieldReferences(
        resource.rawConfig,
        resource.id,
      );
      for (const fieldReference of fieldReferences) {
        addCredentialUse(uses, fieldReference.id, usage);
        fieldReferenceCount += 1;
        const prefix = resource.id + ".";
        const path = fieldReference.path.startsWith(prefix)
          ? fieldReference.path.slice(prefix.length)
          : fieldReference.path;
        let list = fieldReferencesByResource.get(resource.id);
        if (list === undefined) {
          list = [];
          fieldReferencesByResource.set(resource.id, list);
        }
        list.push({
          path,
          credentialId: fieldReference.id,
          field: fieldReference.field,
        });
      }
    }
    return { uses, fieldReferenceCount, fieldReferencesByResource };
  });

const describeCredentialResources = (
  resources: ReadonlyArray<CredentialResourceUsage>,
): string => {
  if (resources.length === 1) return `resource "${resources[0]!.id}"`;
  return `resources ${resources.map((resource) => `"${resource.id}"`).join(", ")}`;
};

const prepareCredentialCapabilities = (
  uses: ReadonlyMap<string, ReadonlyArray<CredentialResourceUsage>>,
  declared: Map<string, ParsedCredentialConfig>,
  confirm: ((info: CredentialAuthorizationInfo) => Effect.Effect<void, unknown>) | undefined,
  oauthHost: CredentialOAuthHost | undefined,
) =>
  Effect.gen(function* () {
    const prepared = new Map<string, PreparedCredential>();
    for (const [id, resources] of uses) {
      const credential = yield* ensureCredentialConfig(id, declared);
      const resourceDescription = describeCredentialResources(resources);
      yield* Effect.logInfo(
        `Authorizing credential "${credential.id}" (${credential.oauth}) for ${resourceDescription}`,
      );
      const authorizationInfo: CredentialAuthorizationInfo = {
        id: credential.id,
        oauth: credential.oauth,
        resourceIds: resources.map((resource) => resource.id),
      };
      const handlesPrompt = credential.definition.handlesAuthorizationPrompt === true;
      if (!handlesPrompt && confirm !== undefined) {
        yield* confirm(authorizationInfo);
      }
      const capability = yield* credential.definition
        .connect(credential.value, {
          id: credential.id,
          oauth: credential.oauth,
          resources: [...resources],
          confirmAuthorization:
            handlesPrompt && confirm !== undefined ? confirm(authorizationInfo) : Effect.void,
          ...(oauthHost === undefined ? {} : { oauthHost }),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new Error(
                `Credential "${credential.id}" authorization failed: ${errorMessage(cause)}`,
              ),
          ),
        );
      prepared.set(id, { capability, id: credential.id, oauth: credential.oauth });
      yield* Effect.logInfo(
        `Credential "${credential.id}" authorized for ${resourceDescription}`,
      );
    }
    return prepared;
  });

const loadCredentialFields = (
  prepared: ReadonlyMap<string, PreparedCredential>,
  credentialIds: ReadonlyArray<string>,
): Effect.Effect<Map<string, CredentialFields>, Error> =>
  Effect.gen(function* () {
    const fields = new Map<string, CredentialFields>();
    for (const id of credentialIds) {
      if (fields.has(id)) continue;
      const entry = prepared.get(id);
      if (entry === undefined) continue;
      const value = yield* entry.capability.fields.pipe(
        Effect.mapError(
          (cause) =>
            new Error(
              `Could not read fields for credential "${entry.id}": ${errorMessage(cause)}`,
            ),
        ),
      );
      fields.set(id, value as CredentialFields);
    }
    return fields;
  });

const makeCredentialService = (
  prepared: ReadonlyMap<string, PreparedCredential>,
): CredentialService => ({
  get: <Fields = CredentialFields>(credentialId: string) => {
    if (!isValidCredentialId(credentialId)) {
      return Effect.fail(new Error(`Invalid credential id "${credentialId}"`));
    }
    const entry = prepared.get(credentialId);
    if (entry === undefined) {
      return Effect.fail(
        new Error(`Credential "${credentialId}" is not configured for this run`),
      );
    }
    const target: CredentialTarget<Fields> = {
      id: entry.id,
      oauth: entry.oauth,
      fields: entry.capability.fields as Effect.Effect<Fields, unknown>,
      refresh: entry.capability.refresh as Effect.Effect<Fields, unknown>,
    };
    return Effect.succeed(target);
  },
});

interface ResourceRuntimePlan {
  readonly id: string;
  readonly definition: ResourceDefinition<any, any>;
  readonly requirements: ReadonlyArray<unknown>;
  readonly rawConfig: unknown;
}

const makeResourcePlan = (
  declarations: ReadonlyArray<ResourceDeclaration>,
  definitions: ReadonlyMap<string, ResourceDefinition<any, any>>,
  requirements: ReadonlyMap<string, ReadonlyArray<unknown>>,
  config: Record<string, unknown>,
  observer: RunObserver | undefined,
): Effect.Effect<ReadonlyArray<ResourceRuntimePlan>, unknown> =>
  Effect.gen(function* () {
    const plans: ResourceRuntimePlan[] = [];
    for (const declaration of declarations) {
      const id = resourceId(declaration);
      const definition = definitions.get(declaration.kind);
      if (definition === undefined) {
        const message = `Unknown resource kind "${declaration.kind}"`;
        observer?.resourceChanged?.(id, "failed", message);
        return yield* Effect.fail(new Error(message));
      }
      if (!(id in config) && definition.configOptional !== true) {
        const message = `Missing config for resource "${id}"`;
        observer?.resourceChanged?.(id, "failed", message);
        return yield* Effect.fail(new Error(message));
      }
      const rawConfig = yield* resolveConfigEnv(
        id in config ? config[id] : {},
        `${RESOURCES_CONFIG_KEY}.${id}`,
      ).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => observer?.resourceChanged?.(id, "failed", error.message)),
        ),
      );
      plans.push({
        id,
        definition,
        requirements: requirements.get(id) ?? [],
        rawConfig,
      });
    }
    return plans;
  });

/** Evaluate a script in runtime mode: validate all configs, connect resources, then execute the returned program. */
const resourceDataSegment = (id: string): string => {
  const encoded = encodeURIComponent(id).replaceAll(".", "%2E");
  return encoded.length === 0 ? "%00" : encoded;
};

export const runScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
  options: RunScriptOptions = {},
): Effect.Effect<void, unknown, Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const script = yield* loadScript(path);
      const pathService = yield* Path.Path;
      const projectRoot = pathService.dirname(pathService.resolve(path));
      const dataRoot =
        options.dataRoot === undefined
          ? pathService.join(projectRoot, ".ballast", "resources")
          : pathService.resolve(options.dataRoot);
      const declarations: ResourceDeclaration[] = [];
      const requirements = new Map<string, unknown[]>();
      const subscriptions: Array<{
        key: RuntimeKey<SubscriptionRuntime<any>>;
        producer: SubscriptionProducer<any>;
        options: SubscriptionOptions;
        attributes: Readonly<Record<string, string>> | undefined;
      }> = [];
      const definitions = definitionsByKind(resources);
      const storeHost = options.storeHost ?? makeStoreHostMemory();
      const artifacts: ArtifactManifest[] = [];
      let apiStart: ApiStart | undefined;

      const host = Layer.succeed(ScriptHost, {
        phase: "runtime",
        declare: (declaration, definition) =>
        declareWithDefinition(declarations, definitions, declaration, definition),
        addRequirement: (id, requirement) =>
          Effect.sync(() => {
            const list = requirements.get(id) ?? [];
            list.push(requirement);
            requirements.set(id, list);
          }),
        declareArtifact: (artifact) =>
          Effect.sync(() => {
            if (!artifacts.some((item) => item.name === artifact.name)) {
              artifacts.push(artifact);
            }
          }),
        declareApi: () => Effect.fail(new ApiDeclarationError()),
        registerApi: (start) =>
          Effect.gen(function* () {
            if (apiStart !== undefined) return yield* Effect.fail(new ApiDeclarationError());
            apiStart = start;
          }),
        declareStore: () => Effect.void,
        unresolved: () => Effect.void,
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
      });
      const hostLayer = Layer.mergeAll(
        host,
        Layer.succeed(StoreHost, storeHost),
      );

      const program = yield* provideArtifactHost(options.artifactHost, Effect.provide(initializeScript(script), hostLayer));

      const observer = options.observer;
      observer?.artifactsDeclared?.(
        artifacts.map((artifact) => ({
          name: artifact.name,
          ...(artifact.title === undefined ? {} : { title: artifact.title }),
          ...(artifact.description === undefined ? {} : { description: artifact.description }),
          ...(artifact.transparent === true ? { transparent: true } : {}),
          ...(options.artifactHost === undefined
            ? {}
            : {
                url: artifactPageUrl(
                  options.artifactHost,
                  artifact.name,
                  artifact.transparent === true,
                ),
              }),
        })),
      );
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
          new Error("Config file must contain a JSON object"),
        );
      }

      const credentialDefinitions = options.credentials ?? [];
      const declaredCredentials = yield* parseCredentialConfigs(
        config[CREDENTIALS_CONFIG_KEY],
        credentialDefinitions,
      );
      const resourceConfigs = yield* readResourceConfigs(config);
      const resourcePlans = yield* makeResourcePlan(
        declarations,
        definitions,
        requirements,
        resourceConfigs,
        observer,
      );
      const usage = yield* collectCredentialUsage(resourcePlans);
      for (const credentialId of usage.uses.keys()) {
        yield* ensureCredentialConfig(credentialId, declaredCredentials);
      }

      const preparedCredentials =
        options.validateOnly === true
          ? new Map<string, PreparedCredential>()
          : yield* prepareCredentialCapabilities(
              usage.uses,
              declaredCredentials,
              options.confirmCredentialAuthorization,
              options.oauthHost,
            );
      const credentialFields =
        options.validateOnly === true || usage.fieldReferenceCount === 0
          ? new Map<string, CredentialFields>()
          : yield* loadCredentialFields(preparedCredentials, [...usage.uses.keys()]);

      // Validate every declared resource before opening any connection.
      const validated: Array<{
        id: string;
        kind: string;
        definition: ResourceDefinition<any, any>;
        value: unknown;
        requirements: ReadonlyArray<unknown>;
      }> = [];
      for (const resource of resourcePlans) {
        const resolvedConfig =
          options.validateOnly === true
            ? resource.rawConfig
            : yield* resolveConfigCredentialFields(
                resource.rawConfig,
                credentialFields,
                resource.id,
              );
        const value = yield* Schema.decodeUnknownEffect(resource.definition.config)(
          resolvedConfig,
        ).pipe(
          Effect.mapError(
            (error) =>
              new Error(`Invalid config for resource "${resource.id}": ${error.message}`),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => observer?.resourceChanged?.(resource.id, "failed", error.message)),
          ),
        );
        validated.push({
          id: resource.id,
          kind: resource.definition.kind,
          definition: resource.definition,
          value,
          requirements: resource.requirements,
        });
      }

      // Run every resource's preflight validation before opening any connection.
      for (const item of validated) {
        if (item.definition.validate !== undefined) {
          yield* item.definition.validate(item.value, item.requirements, {}).pipe(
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

      const webSocketConstructorContext = yield* Layer.build(
        makeObservedWebSocketConstructorLayer(observer),
      );
      const webSocketConstructor = Context.get(
        webSocketConstructorContext,
        Socket.WebSocketConstructor,
      );
      const httpClientContext = yield* Layer.build(FetchHttpClient.layer);
      const httpClient = Context.get(httpClientContext, HttpClient.HttpClient);
      const childProcessContext = yield* Layer.build(
        NodeChildProcessSpawner.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
        ),
      );
      const childProcessSpawner = withWindowsConsoleHidden(
        Context.get(childProcessContext, ChildProcessSpawner.ChildProcessSpawner),
      );
      const credentials = makeCredentialService(preparedCredentials);
      const capabilities = new Map<string, unknown>();
      const pendingCapabilities = new Map<string, Deferred.Deferred<unknown, never>>();
      const connectionOrder = yield* orderResourceDependencies(validated);
      const connectContextFor = (
        item: (typeof connectionOrder)[number],
      ): ResourceConnectContext => {
        const credentialFields = usage.fieldReferencesByResource.get(item.id);
        const dataDirectory = pathService.join(
          dataRoot,
          resourceDataSegment(item.id),
        );
        let dataDirectoryReady = false;
        return {
          id: item.id,
          requirements: item.requirements,
          credentials,
          resources: {
            get: (id) => capabilities.get(id),
          },
          get dataDirectory(): string {
            if (!dataDirectoryReady) {
              mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
              dataDirectoryReady = true;
            }
            return dataDirectory;
          },
          ...(credentialFields === undefined || credentialFields.length === 0
            ? {}
            : { credentialFields }),
          reportStatus: (status, detail) => {
            if (detail === undefined) observer?.resourceChanged?.(item.id, status);
            else observer?.resourceChanged?.(item.id, status, detail);
          },
        };
      };

      if (options.failFast === true) {
        for (const item of connectionOrder) {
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
          const capability = yield* item.definition
            .connect(item.value, connectContextFor(item))
            .pipe(
              Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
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
          capabilities.set(
            item.id,
            observeSocketServerCapability(capability, observer, item.id),
          );
        }
      } else {
        const retryDelay = options.reconnectDelay ?? "1 second";
        const retryMillis = Math.max(1, Math.round(Duration.toMillis(retryDelay)));
        const retryLabel =
          retryMillis >= 1000
            ? (retryMillis % 1000 === 0
                ? String(retryMillis / 1000)
                : (retryMillis / 1000).toFixed(1)) + "s"
            : retryMillis + "ms";

        for (const item of connectionOrder) {
          yield* Deferred.make<unknown, never>().pipe(
            Effect.tap((pending) =>
              Effect.sync(() => {
                pendingCapabilities.set(item.id, pending);
              }),
            ),
          );
        }

        for (const item of connectionOrder) {
          const pending = pendingCapabilities.get(item.id)!;
          const connectContext = connectContextFor(item);
          const dependencyIds = item.requirements.flatMap((requirement) =>
            isResourceDependencyRequirement(requirement) ? [requirement.id] : [],
          );
          const supervisor = Effect.gen(function* () {
            for (const dependencyId of dependencyIds) {
              const dependency = pendingCapabilities.get(dependencyId);
              if (dependency !== undefined) yield* Deferred.await(dependency);
            }
            observer?.resourceChanged?.(item.id, "connecting");
            let attempt = 0;
            while (true) {
              attempt += 1;
              const attemptScope = yield* Scope.make();
              const exit = yield* item.definition
                .connect(item.value, connectContext)
                .pipe(
                  Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                  Scope.provide(attemptScope),
                  Effect.onExit((result) =>
                    Exit.isSuccess(result)
                      ? Effect.void
                      : Scope.close(attemptScope, result),
                  ),
                  Effect.exit,
                );
              if (Exit.isSuccess(exit)) {
                const capability = observeSocketServerCapability(
                  exit.value,
                  observer,
                  item.id,
                );
                yield* Effect.addFinalizer(() =>
                  Scope.close(attemptScope, Exit.void).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        if (observer !== undefined) {
                          observer.resourceChanged?.(item.id, "disconnected");
                        }
                      }),
                    ),
                  ),
                );
                capabilities.set(item.id, capability);
                observer?.resourceChanged?.(item.id, "connected");
                yield* Deferred.succeed(pending, capability);
                return;
              }
              if (Cause.hasInterrupts(exit.cause)) return;
              const detail = causeMessage(exit.cause);
              yield* Effect.logWarning(
                `Connection failed (attempt ${attempt}): ${detail}; retrying in ${retryLabel}`,
              );
              observer?.resourceChanged?.(
                item.id,
                "reconnecting",
                `connection failed: ${detail}; retrying in ${retryLabel}`,
              );
              yield* Effect.sleep(retryDelay);
            }
          }).pipe(
            Effect.annotateLogs({ [ballastResourceAnnotation]: item.id }),
          );
          yield* Effect.forkScoped(supervisor, { startImmediately: true });
        }
      }

      const subscriptionRunners: Array<Effect.Effect<void, any, ScriptRuntimeServices>> = [];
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

      const runtime = makeRuntime(capabilities, pendingCapabilities);
      if (options.artifactPort !== undefined && apiStart !== undefined) {
        yield* Effect.forkScoped(
          apiStart(options.artifactPort, runtime).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          ),
        );
      }

      // Producer success never ends a runtime. The returned program owns its
      // lifetime; raceFirst propagates producer failures and interrupts/awaits
      // the losing branch before the resource/API scope closes.
      const producers = Effect.all(subscriptionRunners, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(Effect.never));
      yield* Effect.raceFirst(producers, program).pipe(
        Effect.provideService(Runtime, runtime),
        Effect.provideService(StoreHost, storeHost),
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      );
    }),
  );

export interface PreflightResourceResult {
  readonly id: string;
  readonly kind: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface PreflightCredentialResult {
  readonly id: string;
  readonly oauth: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface PreflightReport {
  readonly credentials: ReadonlyArray<PreflightCredentialResult>;
  readonly resources: ReadonlyArray<PreflightResourceResult>;
}
interface PreflightItem {
  readonly id: string;
  readonly kind: string;
  readonly definition: ResourceDefinition<any, any> | undefined;
  readonly requirements: ReadonlyArray<unknown>;
  rawConfig: unknown;
  error: string | undefined;
  credentialIds: ReadonlyArray<string>;
}

/** Validate the script's config and run preflight checks for every resource without connecting. */
export const preflightScript = (
  path: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
  options: PreflightScriptOptions = {},
): Effect.Effect<PreflightReport, unknown, Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const script = yield* loadScript(path);
      const declarations: ResourceDeclaration[] = [];
      const requirements = new Map<string, unknown[]>();
      const definitions = definitionsByKind(resources);

      let subscriptionCount = 0;
      let api: ApiManifest | undefined;
      const host = Layer.succeed(ScriptHost, {
        phase: "plan",
        declare: (declaration, definition) =>
        declareWithDefinition(declarations, definitions, declaration, definition),
        addRequirement: (id, requirement) =>
          Effect.sync(() => {
            const list = requirements.get(id) ?? [];
            list.push(requirement);
            requirements.set(id, list);
          }),
        declareArtifact: () => Effect.void,
        declareApi: (next) =>
          Effect.gen(function* () {
            if (api !== undefined) return yield* Effect.fail(new ApiDeclarationError());
            api = next;
          }),
        registerApi: () => Effect.fail(new ApiDeclarationError()),
        declareStore: () => Effect.void,
        unresolved: () => Effect.void,
        registerSubscription: <Event>(_producer: SubscriptionProducer<Event>, options: SubscriptionOptions) =>
          Effect.sync(() =>
            runtimeKey<SubscriptionRuntime<Event>>(`subscription:${options.id}:${subscriptionCount++}`),
          ),
      });
      const hostLayer = Layer.mergeAll(
        host,
        Layer.succeed(StoreHost, makeStoreHostMemory()),
      );

      yield* provideArtifactHost(options.artifactHost, Effect.provide(initializeScript(script), hostLayer));

      if (!isRecord(config)) {
        return yield* Effect.fail(
          new Error("Config file must contain a JSON object"),
        );
      }

      const credentialDefinitions = options.credentials ?? [];
      const declaredCredentials = yield* parseCredentialConfigs(
        config[CREDENTIALS_CONFIG_KEY],
        credentialDefinitions,
      );
      const resourceConfigs = yield* readResourceConfigs(config);

      const items: PreflightItem[] = [];
      for (const declaration of declarations) {
        const id = resourceId(declaration);
        const kind = declaration.kind;
        const definition = definitions.get(kind);
        const item: PreflightItem = {
          id,
          kind,
          definition,
          requirements: requirements.get(id) ?? [],
          rawConfig: undefined,
          error: undefined,
          credentialIds: [],
        };
        items.push(item);
        if (definition === undefined) {
          item.error = `Unknown resource kind "${kind}"`;
          continue;
        }
        if (!(id in resourceConfigs) && definition.configOptional !== true) {
          item.error = "Missing config";
          continue;
        }
        const rawResult = yield* resolveConfigEnv(
          id in resourceConfigs ? resourceConfigs[id] : {},
          `${RESOURCES_CONFIG_KEY}.${id}`,
        ).pipe(
          Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error: error.message }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        );
        if (!rawResult.ok) {
          item.error = rawResult.error;
          continue;
        }
        item.rawConfig = rawResult.value;

        const credentialIds = new Set<string>();
        let credentialError: string | undefined;
        for (const credentialId of definition.credentialRefs?.(item.rawConfig) ?? []) {
          if (!isValidCredentialId(credentialId)) {
            credentialError = `Invalid credential id "${credentialId}"`;
            break;
          }
          credentialIds.add(credentialId);
        }
        if (credentialError !== undefined) {
          item.error = credentialError;
          continue;
        }
        const referencesResult = yield* collectCredentialFieldReferences(item.rawConfig, id).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error: error.message }),
            onSuccess: (references) => ({ ok: true as const, references }),
          }),
        );
        if (!referencesResult.ok) {
          item.error = referencesResult.error;
          continue;
        }
        for (const reference of referencesResult.references) {
          credentialIds.add(reference.id);
        }
        item.credentialIds = [...credentialIds];
      }

      const usage = new Map<string, CredentialResourceUsage[]>();
      for (const item of items) {
        if (item.error !== undefined || item.definition === undefined) continue;
        const undeclared = item.credentialIds.find(
          (credentialId) => !declaredCredentials.has(credentialId),
        );
        if (undeclared !== undefined) {
          item.error = `Credential "${undeclared}" is not declared in the credentials config section`;
          continue;
        }
        for (const credentialId of item.credentialIds) {
          addCredentialUse(usage, credentialId, {
            id: item.id,
            requirements: item.requirements,
          });
        }
      }

      // Offline preflight (`check`) validates stored credentials without
      // network requests or prompts. `authorize` runs the full OAuth flow.
      const offline = options.mode === "check";
      const credentialResults: PreflightCredentialResult[] = [];
      const preparedCredentials = new Map<string, PreparedCredential>();
      const failedCredentials = new Map<string, string>();
      for (const [credentialId, credential] of declaredCredentials) {
        const credentialResources = usage.get(credentialId);
        if (credentialResources === undefined) {
          const result: PreflightCredentialResult = {
            id: credentialId,
            oauth: credential.oauth,
            ok: true,
          };
          credentialResults.push(result);
          if (options.onCredentialResult !== undefined) {
            yield* options.onCredentialResult(result);
          }
          continue;
        }
        const info: CredentialAuthorizationInfo = {
          id: credential.id,
          oauth: credential.oauth,
          resourceIds: [],
        };
        if (options.onCredentialStarted !== undefined) {
          yield* options.onCredentialStarted(info);
        }
        yield* Effect.logInfo(
          `${offline ? "Checking" : "Authorizing"} credential "${credential.id}" (${credential.oauth})`,
        );
        const resultEffect = offline
          ? credential.definition.preflight === undefined
            ? Effect.fail(
                new Error(
                  `Credential provider "${credential.oauth}" does not support offline preflight`,
                ),
              )
            : credential.definition.preflight(credential.value, {
                id: credential.id,
                oauth: credential.oauth,
                resources: [...credentialResources],
                ...(options.oauthHost === undefined ? {} : { oauthHost: options.oauthHost }),
              })
          : Effect.gen(function* () {
              const handlesPrompt = credential.definition.handlesAuthorizationPrompt === true;
              if (!handlesPrompt && options.confirmCredentialAuthorization !== undefined) {
                yield* options.confirmCredentialAuthorization(info);
              }
              return yield* credential.definition.connect(credential.value, {
                id: credential.id,
                oauth: credential.oauth,
                resources: [...credentialResources],
                confirmAuthorization:
                  handlesPrompt && options.confirmCredentialAuthorization !== undefined
                    ? options.confirmCredentialAuthorization(info)
                    : Effect.void,
                ...(options.oauthHost === undefined ? {} : { oauthHost: options.oauthHost }),
              });
            });
        const connectResult = yield* resultEffect.pipe(
          Effect.mapError(
            (cause) =>
              new Error(
                `Credential "${credential.id}" ${offline ? "preflight" : "authorization"} failed: ${errorMessage(cause)}`,
              ),
          ),
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error: error.message }),
            onSuccess: (capability) => ({ ok: true as const, capability }),
          }),
        );
        if (!connectResult.ok) {
          failedCredentials.set(credentialId, connectResult.error);
          const result: PreflightCredentialResult = {
            id: credentialId,
            oauth: credential.oauth,
            ok: false,
            error: connectResult.error,
          };
          credentialResults.push(result);
          if (options.onCredentialResult !== undefined) {
            yield* options.onCredentialResult(result);
          }
          continue;
        }
        preparedCredentials.set(credentialId, {
          capability: connectResult.capability,
          id: credential.id,
          oauth: credential.oauth,
        });
        const result: PreflightCredentialResult = {
          id: credentialId,
          oauth: credential.oauth,
          ok: true,
        };
        credentialResults.push(result);
        if (options.onCredentialResult !== undefined) {
          yield* options.onCredentialResult(result);
        }
        yield* Effect.logInfo(
          `Credential "${credential.id}" (${credential.oauth}) ${offline ? "valid" : "authorized"}`,
        );
      }
      const credentialFields = yield* loadCredentialFields(preparedCredentials, [
        ...preparedCredentials.keys(),
      ]);

      const results: PreflightResourceResult[] = [];
      for (const item of items) {
        if (item.error !== undefined || item.definition === undefined) {
          results.push({
            id: item.id,
            kind: item.kind,
            ok: false,
            error: item.error ?? `Unknown resource kind "${item.kind}"`,
          });
          continue;
        }
        const failedCredentialId = item.credentialIds.find((credentialId) =>
          failedCredentials.has(credentialId),
        );
        if (failedCredentialId !== undefined) {
          results.push({
            id: item.id,
            kind: item.kind,
            ok: false,
            error: `Credential "${failedCredentialId}" ${offline ? "preflight" : "authorization"} failed`,
          });
          continue;
        }
        const definition = item.definition;
        const run = Effect.gen(function* () {
          const resolved = yield* resolveConfigCredentialFields(
            item.rawConfig,
            credentialFields,
            item.id,
          );
          const value = yield* Schema.decodeUnknownEffect(definition.config)(resolved).pipe(
            Effect.mapError(
              (error) =>
                new Error(`Invalid config for resource "${item.id}": ${error.message}`),
            ),
          );
          if (definition.validate !== undefined) {
            yield* definition.validate(value, item.requirements, { offline }).pipe(
              Effect.mapError((error) =>
                error instanceof Error ? error : new Error(String(error)),
              ),
            );
          }
        });
        const result = yield* run.pipe(
          Effect.match({
            onFailure: (error): PreflightResourceResult => ({
              id: item.id,
              kind: item.kind,
              ok: false,
              error: error.message,
            }),
            onSuccess: (): PreflightResourceResult => ({
              id: item.id,
              kind: item.kind,
              ok: true,
            }),
          }),
        );
        results.push(result);
      }
      return { credentials: credentialResults, resources: results };
    }),
  );