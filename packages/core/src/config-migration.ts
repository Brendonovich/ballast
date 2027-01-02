import { RESOURCES_CONFIG_KEY } from "./resource.ts";

const TOP_LEVEL_CONFIG_KEYS = new Set(["$schema", "credentials", RESOURCES_CONFIG_KEY]);
const LEGACY_CREDENTIAL_REFERENCE = /\{oauth:([^}]+)\}/g;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ConfigMigration {
  /** The config after migration; unchanged configs are returned as-is. */
  readonly config: unknown;
  readonly changed: boolean;
  /** Top-level resource ids that were moved under `resources`. */
  readonly movedResources: ReadonlyArray<string>;
  /** Number of legacy `{oauth:...}` references rewritten to `{credential:...}`. */
  readonly migratedCredentialReferences: number;
}

const migrateCredentialReferences = (
  value: unknown,
): { readonly value: unknown; readonly count: number } => {
  if (typeof value === "string") {
    let count = 0;
    const migrated = value.replace(LEGACY_CREDENTIAL_REFERENCE, (_match, token: string) => {
      count += 1;
      return `{credential:${token}}`;
    });
    return count === 0 ? { value, count } : { value: migrated, count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    let changed = false;
    const items = value.map((item) => {
      const migrated = migrateCredentialReferences(item);
      count += migrated.count;
      if (migrated.count > 0) changed = true;
      return migrated.value;
    });
    return changed ? { value: items, count } : { value, count: 0 };
  }
  if (isRecord(value)) {
    let count = 0;
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const migrated = migrateCredentialReferences(item);
      count += migrated.count;
      if (migrated.count > 0) changed = true;
      return [key, migrated.value] as const;
    });
    return changed ? { value: Object.fromEntries(entries), count } : { value, count: 0 };
  }
  return { value, count: 0 };
};

/**
 * Upgrade a config document to the current shape: resource configs live under
 * top-level `resources`, and credential field references use the
 * `{credential:<id>.<field>}` form instead of the legacy `{oauth:...}` prefix.
 * Invalid documents are left for normal config validation to reject.
 */
export const migrateConfig = (input: unknown): ConfigMigration => {
  if (!isRecord(input)) {
    const references = migrateCredentialReferences(input);
    return {
      config: references.value,
      changed: references.count > 0,
      movedResources: [],
      migratedCredentialReferences: references.count,
    };
  }

  const topLevelResourceKeys = Object.keys(input).filter(
    (key) => !TOP_LEVEL_CONFIG_KEYS.has(key),
  );
  const existingResources = input[RESOURCES_CONFIG_KEY];
  const canMoveResources =
    topLevelResourceKeys.length > 0 &&
    (existingResources === undefined || isRecord(existingResources));
  let base: Record<string, unknown> = input;
  if (canMoveResources) {
    const moved = Object.fromEntries(
      topLevelResourceKeys.map((key) => [key, input[key]]),
    );
    const resources =
      existingResources === undefined ? moved : { ...existingResources, ...moved };
    const ordered: Array<[string, unknown]> = [];
    let insertedResources = false;
    for (const [key, value] of Object.entries(input)) {
      if (key === RESOURCES_CONFIG_KEY) {
        if (!insertedResources) {
          ordered.push([RESOURCES_CONFIG_KEY, resources]);
          insertedResources = true;
        }
        continue;
      }
      if (!TOP_LEVEL_CONFIG_KEYS.has(key)) {
        if (!insertedResources) {
          ordered.push([RESOURCES_CONFIG_KEY, resources]);
          insertedResources = true;
        }
        continue;
      }
      ordered.push([key, value]);
    }
    if (!insertedResources) ordered.push([RESOURCES_CONFIG_KEY, resources]);
    base = Object.fromEntries(ordered);
  }

  const references = migrateCredentialReferences(base);
  const movedResources = canMoveResources ? topLevelResourceKeys : [];
  return {
    config: references.value,
    changed: movedResources.length > 0 || references.count > 0,
    movedResources,
    migratedCredentialReferences: references.count,
  };
};

/** Human-readable summary of what a config migration changed. */
export const describeConfigMigration = (migration: ConfigMigration): string => {
  const parts: Array<string> = [];
  if (migration.movedResources.length > 0) {
    const count = migration.movedResources.length;
    parts.push(
      `moved ${count} resource config${count === 1 ? "" : "s"} under "${RESOURCES_CONFIG_KEY}"`,
    );
  }
  if (migration.migratedCredentialReferences > 0) {
    const count = migration.migratedCredentialReferences;
    parts.push(
      `updated ${count} credential reference${count === 1 ? "" : "s"}`,
    );
  }
  return parts.join(" and ");
};
