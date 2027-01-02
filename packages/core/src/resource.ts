import { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { Scope } from "effect/Scope";
import {
  normalizeCredentialSource,
  type CredentialDefinition,
  type CredentialService,
} from "./credential.ts";
import type { ResourceStatus } from "./observer.ts";
import { runtimeKey, type RuntimeKey } from "./runtime.ts";

export interface ResourceDeclaration {
  /** Integration-defined resource kind, e.g. "obs.connection". */
  readonly kind: string;
  /** Globally unique id for this resource in the project. Keys its config and runtime capability. */
  readonly id: string;
}

export interface ResourceCredentialFieldReference {
  /** Field path within this resource's config, e.g. `auth.accessToken`. */
  readonly path: string;
  /** User-defined credential id referenced by that field. */
  readonly credentialId: string;
  /** Credential field name referenced by that field. */
  readonly field: string;
}

export interface ResourceConnectContext {
  /** Globally unique resource id. */
  readonly id: string;
  /** Requirements recorded for this resource while the script init ran. */
  readonly requirements?: ReadonlyArray<unknown>;
  /** OAuth credentials prepared for this run, keyed by user-defined credential id. */
  readonly credentials?: CredentialService;
  /** Credential field references found in this resource's config, with relative config paths. */
  readonly credentialFields?: ReadonlyArray<ResourceCredentialFieldReference>;
  /** Capabilities of already-connected resource dependencies. */
  readonly resources?: ResourceCapabilities;
  /**
   * Persistent directory reserved for this resource under
   * `<projectRoot>/.ballast/resources/<encoded resource id>`. Reading the
   * property creates the directory on first access.
   */
  readonly dataDirectory: string;
  /** Report a later connection lifecycle change, e.g. reconnecting after a dropped socket. */
  readonly reportStatus: (status: ResourceStatus, detail?: string) => void;
}

export interface ResourceCapabilities {
  /** Look up a connected dependency capability by resource id. */
  readonly get: (id: string) => unknown;
}

/** A declaration reference used to express a dependency between resources. */
export interface ResourceReference {
  readonly id: string;
  readonly kind: string;
}

export const resourceDependencyType = "ballast.resource-dependency";

/** Requirement value recorded on a dependent resource for a resource it needs. */
export interface ResourceDependencyRequirement extends ResourceReference {
  readonly type: typeof resourceDependencyType;
}

export const resourceDependencyRequirement = (
  reference: ResourceReference,
): ResourceDependencyRequirement => ({
  type: resourceDependencyType,
  id: reference.id,
  kind: reference.kind,
});

export const isResourceDependencyRequirement = (
  value: unknown,
): value is ResourceDependencyRequirement =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly type?: unknown }).type === resourceDependencyType &&
  typeof (value as { readonly id?: unknown }).id === "string" &&
  typeof (value as { readonly kind?: unknown }).kind === "string";

/** Retrieve typed dependency capabilities from the resource connect context. */
export const requireResourceCapability = <A>(
  context: ResourceConnectContext,
  id: string,
): A => {
  const capability = context.resources?.get(id);
  if (capability === undefined) {
    throw new Error(`Resource dependency "${id}" is not connected`);
  }
  return capability as A;
};

export interface ResourceValidationContext {
  /** True for non-interactive offline preflight: must not perform network requests. */
  readonly offline?: boolean;
}

export interface ResourceDefinition<Config, Capability> {
  /** Stable resource kind, e.g. "integration.resource". */
  readonly kind: string;
  /** Schema for the JSON config supplied for each declared resource. */
  readonly config: Schema.Codec<Config, unknown, never, never>;
  /** When true, the config file may omit this resource's entry and an empty object is used. */
  readonly configOptional?: boolean;
  /** Optional preflight validation run with the decoded config and declared requirements. */
  readonly validate?: (
    config: Config,
    requirements: ReadonlyArray<unknown>,
    context: ResourceValidationContext,
  ) => Effect.Effect<void, unknown>;
  /** Build this resource's live runtime capability; scoped cleanup closes it. */
  readonly connect: (
    config: Config,
    context: ResourceConnectContext,
  ) => Effect.Effect<Capability, unknown, Scope | HttpClient.HttpClient>;
  /**
   * Optionally discover credential references from this resource's env-resolved
   * raw config before validation, so referenced credentials can be authorized
   * with this resource's requirements and shared across resources.
   */
  readonly credentialRefs?: (config: unknown) => ReadonlyArray<string>;
}

const ENV_REFERENCE = /\{env:([^}]+)\}/g;

/**
 * Resolve config string values containing "{env:NAME}" references from process.env.
 * References are substituted inline; strings without them are left as-is.
 * Missing environment variables fail with the config field path.
 */
export const resolveConfigEnv = (value: unknown, path = ""): Effect.Effect<unknown, Error> =>
  Effect.gen(function* () {
    if (typeof value === "string") {
      if (!value.includes("{env:")) return value;
      let resolvedValue = "";
      let cursor = 0;
      for (const match of value.matchAll(ENV_REFERENCE)) {
        const name = match[1]!;
        const resolved = process.env[name];
        if (resolved === undefined) {
          return yield* Effect.fail(
            new Error(
              `Environment variable "${name}" is not set${path === "" ? "" : ` (referenced by config field "${path}")`}`,
            ),
          );
        }
        const index = match.index ?? 0;
        resolvedValue += value.slice(cursor, index) + resolved;
        cursor = index + match[0].length;
      }
      resolvedValue += value.slice(cursor);
      return resolvedValue;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let index = 0; index < value.length; index++) {
        items.push(
          yield* resolveConfigEnv(value[index], `${path}[${index}]`),
        );
      }
      return items;
    }
    if (typeof value === "object" && value !== null) {
      const entries: Array<[string, unknown]> = [];
      for (const [key, item] of Object.entries(value)) {
        entries.push([
          key,
          yield* resolveConfigEnv(
            item,
            path === "" ? key : `${path}.${key}`,
          ),
        ]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  });

export const resourceId = (resource: ResourceDeclaration): string => resource.id;

export const resourceRuntimeKey = <A>(id: string): RuntimeKey<A> => runtimeKey(id);

export interface ConfigSchemaDocument {
  readonly dialect: string;
  readonly schema: Record<string, unknown>;
  readonly definitions?: Record<string, unknown>;
}

export const RESOURCES_CONFIG_KEY = "resources";

export const configSchemaMetadata = (
  definition: ResourceDefinition<any, any>,
): ConfigSchemaDocument => Schema.toJsonSchemaDocument(definition.config) as ConfigSchemaDocument;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const credentialConfigSchemaMetadata = (
  definition: CredentialDefinition<any, any>,
): ConfigSchemaDocument =>
  Schema.toJsonSchemaDocument(definition.config) as ConfigSchemaDocument;

const credentialSourcePattern = (domain: string): string => {
  const normalized = normalizeCredentialSource(domain) ?? domain;
  return `^(https?://)?(www\\.)?${escapeRegExp(normalized)}(/.*)?$`;
};

export const credentialEntrySchema = (
  definition: CredentialDefinition<any, any>,
): Record<string, unknown> => {
  const document = credentialConfigSchemaMetadata(definition);
  const schema = document.schema;
  const providerProperties =
    typeof schema.properties === "object" && schema.properties !== null
      ? (schema.properties as Record<string, unknown>)
      : {};
  const providerRequired = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : [];
  return {
    type: "object",
    properties: {
      oauth: {
        type: "string",
        description:
          "OAuth site domain or domain/subpath for this credential, e.g. \"twitch.tv\" or \"twitch.tv/bot\"",
        pattern: credentialSourcePattern(definition.domain),
      },
      ...providerProperties,
    },
    required: ["oauth", ...providerRequired.filter((item) => item !== "oauth")],
    ...(schema.additionalProperties === undefined
      ? {}
      : { additionalProperties: schema.additionalProperties }),
  };
};

/**
 * Combined JSON Schema for the config file, with resource configs under the
 * top-level `resources` section keyed by globally unique resource id and an
 * optional top-level credentials section keyed by user-defined credential id
 * and matched to a provider by each credential's `oauth` domain.
 */
export const configFileSchema = (
  declarations: ReadonlyArray<{
    readonly id: string;
    readonly configSchema: ConfigSchemaDocument;
    readonly configOptional?: boolean;
  }>,
  credentialDefinitions: ReadonlyArray<CredentialDefinition<any, any>> = [],
): Record<string, unknown> => {
  const properties: Record<string, unknown> = {
    $schema: { type: "string" },
  };
  if (credentialDefinitions.length > 0) {
    properties.credentials = {
      type: "object",
      description: "OAuth credentials keyed by user-defined id",
      additionalProperties: {
        oneOf: credentialDefinitions.map((definition) => credentialEntrySchema(definition)),
      },
    };
  }
  const resourceProperties: Record<string, unknown> = {};
  const requiredResources: string[] = [];
  for (const declaration of declarations) {
    resourceProperties[declaration.id] = declaration.configSchema.schema;
    if (declaration.configOptional !== true) requiredResources.push(declaration.id);
  }
  properties[RESOURCES_CONFIG_KEY] = {
    type: "object",
    description: "Resource configs keyed by resource id",
    properties: resourceProperties,
    ...(requiredResources.length === 0 ? {} : { required: requiredResources }),
    additionalProperties: false,
  };
  return {
    // Draft-07 avoids the `$dynamicRef` meta-schema warning in common editors.
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties,
    required: requiredResources.length === 0 ? [] : [RESOURCES_CONFIG_KEY],
    additionalProperties: false,
  };
};
