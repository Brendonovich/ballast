import { Effect, Schema } from "effect";
import type { Scope } from "effect/Scope";
import type { ResourceStatus } from "./observer.ts";
import { runtimeKey, type RuntimeKey } from "./runtime.ts";

export interface ResourceDeclaration {
  /** Integration-defined resource kind, e.g. "obs.connection". */
  readonly kind: string;
  /** Globally unique id for this resource in the project. Keys its config and runtime capability. */
  readonly id: string;
}

export interface ResourceConnectContext {
  /** Globally unique resource id. */
  readonly id: string;
  /** Report a later connection lifecycle change, e.g. reconnecting after a dropped socket. */
  readonly reportStatus: (status: ResourceStatus, detail?: string) => void;
}

export interface ResourceDefinition<Config, Capability> {
  /** Stable resource kind, e.g. "integration.resource". */
  readonly kind: string;
  /** Schema for the JSON config supplied for each declared resource. */
  readonly config: Schema.Codec<Config, unknown, never, never>;
  /** Optional preflight validation run with the decoded config and declared requirements. */
  readonly validate?: (
    config: Config,
    requirements: ReadonlyArray<unknown>,
  ) => Effect.Effect<void, unknown>;
  /** Build this resource's live runtime capability; scoped cleanup closes it. */
  readonly connect: (
    config: Config,
    context: ResourceConnectContext,
  ) => Effect.Effect<Capability, unknown, Scope>;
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

export const configSchemaMetadata = (
  definition: ResourceDefinition<any, any>,
): ConfigSchemaDocument => Schema.toJsonSchemaDocument(definition.config) as ConfigSchemaDocument;

/** Combined JSON Schema for the config file, keyed by globally unique resource id. */
export const configFileSchema = (
  declarations: ReadonlyArray<{ readonly id: string; readonly configSchema: ConfigSchemaDocument }>,
): Record<string, unknown> => {
  const properties: Record<string, unknown> = {
    $schema: { type: "string" },
  };
  for (const declaration of declarations) {
    properties[declaration.id] = declaration.configSchema.schema;
  }
  return {
    // Draft-07 avoids the $dynamicRef meta-schema warning in common editors.
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties,
    required: declarations.map((declaration) => declaration.id),
    additionalProperties: false,
  };
};
