import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import type { IntegrationModule, LoadedIntegration } from "./module.ts";

interface IntegrationPackageJson {
  readonly name?: unknown;
  readonly ballast?: {
    readonly integration?: unknown;
  };
}

/** Package metadata available without importing its runtime entry. */
export interface IntegrationPackage {
  readonly directory: string;
  readonly packageName: string;
  readonly integrationEntry?: string;
}

const readPackage = async (
  directory: string,
): Promise<IntegrationPackage | undefined> => {
  let parsed: IntegrationPackageJson;
  try {
    parsed = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    ) as IntegrationPackageJson;
  } catch {
    return undefined;
  }
  const entry = parsed.ballast?.integration;
  const integrationEntry =
    typeof entry === "string" && entry !== "" ? join(directory, entry) : undefined;
  if (typeof parsed.name !== "string" && integrationEntry === undefined) return undefined;
  return {
    directory,
    packageName: typeof parsed.name === "string" ? parsed.name : directory,
    ...(integrationEntry === undefined ? {} : { integrationEntry }),
  };
};

/**
 * List integration packages directly under the roots without importing them.
 * Descriptor-less packages are included so their script APIs remain available
 * to bundlers and typecheckers. Missing roots are skipped.
 */
export const listIntegrationPackages = async (
  roots: ReadonlyArray<string>,
): Promise<ReadonlyArray<IntegrationPackage>> => {
  const packages: Array<IntegrationPackage> = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkg = await readPackage(join(root, entry.name));
      if (pkg !== undefined) packages.push(pkg);
    }
  }
  return packages;
};

/**
 * Import every integration package directly under `roots`. A package opts in
 * with the `ballast.integration` field; adding one never means editing the
 * service. A package that opts in but fails to load is fatal.
 */
export const discoverIntegrations = (
  roots: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<LoadedIntegration>, Error> =>
  Effect.tryPromise({
    try: async () => {
      const loaded: Array<LoadedIntegration> = [];
      for (const pkg of await listIntegrationPackages(roots)) {
        if (pkg.integrationEntry === undefined) {
          loaded.push({
            directory: pkg.directory,
            packageName: pkg.packageName,
            module: { descriptors: () => [] },
          });
          continue;
        }
        const imported = (await import(
          pathToFileURL(pkg.integrationEntry).href
        )) as Partial<IntegrationModule>;
        if (typeof imported.descriptors !== "function") {
          throw new Error(
            "Integration package " + pkg.packageName + " does not export descriptors() from " + pkg.integrationEntry,
          );
        }
        loaded.push({
          directory: pkg.directory,
          packageName: pkg.packageName,
          module: imported as IntegrationModule,
        });
      }
      return loaded;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Discovery is expensive (it imports every package), so cache it per root set. */
const cache = new Map<string, Promise<ReadonlyArray<LoadedIntegration>>>();

/** `discoverIntegrations` as a shared, cached promise for bundlers and hosts. */
export const discoverIntegrationsCached = (
  roots: ReadonlyArray<string>,
): Promise<ReadonlyArray<LoadedIntegration>> => {
  const key = roots.join(":");
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const value = Effect.runPromise(discoverIntegrations(roots));
  cache.set(key, value);
  return value;
};
