import {
  configSchemaMetadata,
  credentialEntrySchema,
  type ConfigSchemaDocument,
  type ResourceDefinition,
} from "./resource.ts";
import { normalizeCredentialReference, type CredentialDefinition } from "./credential.ts";

export interface PackageResourceVariant {
  /** Discriminator value for this branch, e.g. "clientCredentials". */
  readonly name: string;
  readonly fields: ReadonlyArray<PackageResourceField>;
}

export interface PackageResourceField {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  /** Nested fields when the field describes an object. */
  readonly fields?: ReadonlyArray<PackageResourceField>;
  /** Alternative object shapes for a union field, such as discriminated auth modes. */
  readonly variants?: ReadonlyArray<PackageResourceVariant>;
}

export interface PackageResourceInfo {
  readonly kind: string;
  readonly fields: ReadonlyArray<PackageResourceField>;
  readonly configSchema: ConfigSchemaDocument;
}

export interface PackageCredentialInfo {
  /** Credential domain, e.g. "twitch.tv"; subpaths are allowed at use sites. */
  readonly domain: string;
  readonly fields: ReadonlyArray<PackageResourceField>;
  readonly configSchema: ConfigSchemaDocument;
}

export interface PackageSubscriptionInfo {
  /** Script-facing export name, e.g. "ChatMessage" or "CurrentProgramSceneChanged". */
  readonly name: string;
  /** Protocol event type, e.g. "channel.chat.message" or an OBS event name. */
  readonly type: string;
  readonly scopes: ReadonlyArray<string>;
  readonly docsUrl?: string;
}

export interface PackageRequestInfo {
  /** Script-facing request name, e.g. "sendChatMessage" or "GetSceneList". */
  readonly name: string;
  readonly method?: string;
  readonly path?: string;
  readonly scopes: ReadonlyArray<string>;
  readonly docsUrl?: string;
}

export interface PackageInfo {
  readonly name: string;
  readonly description: string;
  readonly resources: ReadonlyArray<PackageResourceInfo>;
  readonly credentials: ReadonlyArray<PackageCredentialInfo>;
  readonly subscriptions: ReadonlyArray<PackageSubscriptionInfo>;
  readonly requests: ReadonlyArray<PackageRequestInfo>;
  /** Other script-facing exports; resources, subscriptions and requests are listed separately. */
  readonly exports: ReadonlyArray<string>;
}

export interface PackageDescriptor {
  readonly name: string;
  readonly description: string;
  readonly resources?: ReadonlyArray<ResourceDefinition<any, any>>;
  readonly credentials?: ReadonlyArray<CredentialDefinition<any, any>>;
  readonly subscriptions?: ReadonlyArray<PackageSubscriptionInfo>;
  readonly requests?: ReadonlyArray<PackageRequestInfo>;
  readonly exports?: ReadonlyArray<string>;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const schemaType = (schema: unknown): string => {
  const record = asRecord(schema);
  if (record === undefined) return "unknown";
  if (Array.isArray(record.anyOf)) {
    const types = [...new Set(record.anyOf.map(schemaType))];
    return types.join(" | ");
  }
  if (typeof record.const === "string") return JSON.stringify(record.const);
  if (Array.isArray(record.enum)) {
    if (record.enum.length === 1) return JSON.stringify(record.enum[0]);
    return record.enum.map((item) => JSON.stringify(item)).join(" | ");
  }
  if (typeof record.type === "string") return record.type;
  if (Array.isArray(record.type)) return record.type.map(String).join(" | ");
  return "unknown";
};

const parseFields = (schema: Record<string, unknown>): Array<PackageResourceField> => {
  const properties = asRecord(schema.properties) ?? {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  return Object.entries(properties).map(([name, property]) =>
    parseField(name, property, required.has(name)),
  );
};

const variantFrom = (schema: unknown, index: number): PackageResourceVariant => {
  const record = asRecord(schema) ?? {};
  const properties = asRecord(record.properties) ?? {};
  const discriminator = asRecord(properties.type);
  const values = Array.isArray(discriminator?.enum) ? discriminator.enum : [];
  const name = typeof values[0] === "string" ? values[0] : `option ${index + 1}`;
  return { name, fields: parseFields(record) };
};

const parseField = (
  name: string,
  schema: unknown,
  required: boolean,
): PackageResourceField => {
  const record = asRecord(schema);
  if (record === undefined) return { name, type: "unknown", required };

  if (Array.isArray(record.anyOf)) {
    const branches = record.anyOf;
    const nonNull = branches.filter((branch) => asRecord(branch)?.type !== "null");
    const nullable = nonNull.length !== branches.length;
    if (nonNull.length === 1) {
      const inner = parseField(name, nonNull[0], required);
      return nullable ? { ...inner, type: `${inner.type} | null` } : inner;
    }
    const objects = nonNull.filter((branch) => {
      const branchRecord = asRecord(branch);
      return branchRecord?.type === "object" && branchRecord.properties !== undefined;
    });
    if (objects.length === nonNull.length && objects.length > 0) {
      const variants = nonNull.map(variantFrom);
      return nullable
        ? { name, type: "object | null", required, variants }
        : { name, type: "object", required, variants };
    }
    return { name, type: schemaType(record), required };
  }

  if (record.type === "object" && record.properties !== undefined) {
    return { name, type: "object", required, fields: parseFields(record) };
  }

  return { name, type: schemaType(record), required };
};

const resourceInfo = (definition: ResourceDefinition<any, any>): PackageResourceInfo => {
  const configSchema = configSchemaMetadata(definition);
  const root = asRecord(configSchema.schema) ?? {};
  return { kind: definition.kind, fields: parseFields(root), configSchema };
};

const credentialInfo = (
  definition: CredentialDefinition<any, any>,
): PackageCredentialInfo => {
  const schema = credentialEntrySchema(definition);
  const configSchema: ConfigSchemaDocument = {
    dialect: "draft-2020-12",
    schema,
    definitions: {},
  };
  return {
    domain: normalizeCredentialReference(definition.domain) ?? definition.domain,
    fields: parseFields(schema),
    configSchema,
  };
};

/** Build user-facing package metadata from a package's integration definitions. */
export const describePackage = (descriptor: PackageDescriptor): PackageInfo => ({
  name: descriptor.name,
  description: descriptor.description,
  resources: (descriptor.resources ?? []).map(resourceInfo),
  credentials: (descriptor.credentials ?? []).map(credentialInfo),
  subscriptions: descriptor.subscriptions ?? [],
  requests: descriptor.requests ?? [],
  exports: descriptor.exports ?? [],
});

/** Filter packages by full package name or short name (for example "obs" or "@ballast/obs"). */
export const filterPackages = (
  packages: ReadonlyArray<PackageInfo>,
  query?: string,
): ReadonlyArray<PackageInfo> => {
  if (query === undefined || query.trim() === "") return packages;
  const needle = query.trim().toLowerCase();
  const shortName = (name: string) => {
    const slash = name.indexOf("/");
    return slash >= 0 && name.startsWith("@") ? name.slice(slash + 1) : name;
  };
  return packages.filter((pkg) => {
    const name = pkg.name.toLowerCase();
    return name === needle || shortName(name) === needle || name.includes(needle);
  });
};
