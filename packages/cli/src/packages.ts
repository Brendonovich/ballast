import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  describePackage,
  type CredentialDefinition,
  type PackageDescriptor,
  type PackageInfo,
  type ResourceDefinition,
} from "@ballast/core";
import { findPackageRoot } from "./dependencies.ts";

/** A package discovered from its package.json `ballast` entry point. */
export interface DiscoveredPackage {
  readonly name: string;
  readonly directory: string;
  readonly descriptor: PackageDescriptor;
  readonly info: PackageInfo;
}

export interface DiscoveredPackages {
  readonly packages: ReadonlyArray<DiscoveredPackage>;
  readonly resources: ReadonlyArray<ResourceDefinition<any, any>>;
  readonly credentials: ReadonlyArray<CredentialDefinition<any, any>>;
}

interface PackageManifest {
  readonly name?: unknown;
  readonly ballast?: unknown;
  readonly exports?: unknown;
  readonly main?: unknown;
  readonly dependencies?: unknown;
  readonly devDependencies?: unknown;
  readonly optionalDependencies?: unknown;
}

const readManifest = (file: string): PackageManifest | undefined => {
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as PackageManifest;
  } catch {
    return undefined;
  }
};

const manifestDependencyNames = (manifest: PackageManifest | undefined): ReadonlyArray<string> => {
  if (manifest === undefined) return [];
  const names = new Set<string>();
  for (const field of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies]) {
    if (typeof field !== "object" || field === null || Array.isArray(field)) continue;
    for (const name of Object.keys(field)) names.add(name);
  }
  return [...names];
};

const scopedPackageDirs = (nodeModules: string): ReadonlyArray<string> => {
  const scope = join(nodeModules, "@ballast");
  if (!existsSync(scope)) return [];
  try {
    return readdirSync(scope)
      .filter((entry) => !entry.startsWith("."))
      .map((entry) => join(scope, entry));
  } catch {
    return [];
  }
};

const nearestProjectRoot = (scriptPath: string | undefined): string | undefined => {
  if (scriptPath !== undefined) return findPackageRoot(scriptPath);
  return findPackageRoot(join(process.cwd(), "__ballast__.ts"));
};

/** Candidate package directories, ordered to match Node import resolution. */
const candidatePackageDirs = (scriptPath: string | undefined): ReadonlyArray<string> => {
  const dirs: Array<string> = [];
  const seen = new Set<string>();
  const add = (directory: string): void => {
    const key = resolve(directory);
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(directory);
  };

  const projectRoot = nearestProjectRoot(scriptPath);
  if (projectRoot !== undefined) {
    const projectModules = join(projectRoot, "node_modules");
    const projectManifest = readManifest(join(projectRoot, "package.json"));
    for (const name of manifestDependencyNames(projectManifest)) {
      const directory = join(projectModules, ...name.split("/"));
      if (existsSync(join(directory, "package.json"))) add(directory);
    }
    for (const directory of scopedPackageDirs(projectModules)) add(directory);
  }

  return dirs;
};

const manifestEntry = (
  manifest: PackageManifest,
): { readonly path: string; readonly explicit: boolean } | undefined => {
  if (typeof manifest.ballast === "string" && manifest.ballast.trim().length > 0) {
    return { path: manifest.ballast, explicit: true };
  }
  const exports = manifest.exports;
  if (typeof exports === "string") return { path: exports, explicit: false };
  if (typeof exports === "object" && exports !== null && !Array.isArray(exports)) {
    const root = (exports as Record<string, unknown>)["."];
    if (typeof root === "string") return { path: root, explicit: false };
    if (typeof root === "object" && root !== null && !Array.isArray(root)) {
      for (const condition of ["default", "import", "node", "types"]) {
        const target = (root as Record<string, unknown>)[condition];
        if (typeof target === "string") return { path: target, explicit: false };
      }
    }
  }
  if (typeof manifest.main === "string") return { path: manifest.main, explicit: false };
  return undefined;
};

const loadPackage = async (
  directory: string,
): Promise<DiscoveredPackage | undefined> => {
  const manifest = readManifest(join(directory, "package.json"));
  if (manifest === undefined) return undefined;
  const entryInfo = manifestEntry(manifest);
  if (entryInfo === undefined) return undefined;
  const name =
    typeof manifest.name === "string" && manifest.name.length > 0
      ? manifest.name
      : directory;
  const entry = resolve(directory, entryInfo.path);
  if (!existsSync(entry)) {
    if (entryInfo.explicit) {
      throw new Error(
        `Ballast package "${name}" points at missing entry "${entryInfo.path}" in ${directory}/package.json`,
      );
    }
    return undefined;
  }
  let loaded: unknown;
  try {
    loaded = await import(pathToFileURL(entry).href);
  } catch (error) {
    if (!entryInfo.explicit) return undefined;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not load Ballast package "${name}" from ${entry}: ${message}`);
  }
  const descriptor = (loaded as { readonly ballastPackage?: unknown }).ballastPackage;
  if (
    typeof descriptor !== "object" ||
    descriptor === null ||
    typeof (descriptor as { readonly name?: unknown }).name !== "string"
  ) {
    if (!entryInfo.explicit) return undefined;
    throw new Error(
      `Ballast package "${name}" entry ${entry} must export ballastPackage`,
    );
  }
  const typed = descriptor as PackageDescriptor;
  let info: PackageInfo;
  try {
    info = describePackage(typed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Ballast package "${name}" in ${entry}: ${message}`);
  }
  return { name: typed.name, directory, descriptor: typed, info };
};

/**
 * Discover packages and resources from installed package manifests at runtime.
 * A package opts in with a `"ballast": "<entry relative to package root>"`
 * field in package.json, or exports `ballastPackage` from its main export
 * (JSR-published packages strip custom package.json fields).
 */
export const discoverPackages = async (
  options: { readonly scriptPath?: string } = {},
): Promise<DiscoveredPackages> => {
  const packages: Array<DiscoveredPackage> = [];
  const seenNames = new Set<string>();
  const seenDirs = new Set<string>();
  for (const directory of candidatePackageDirs(options.scriptPath)) {
    let key: string;
    try {
      key = realpathSync(directory);
    } catch {
      key = resolve(directory);
    }
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    const manifest = readManifest(join(directory, "package.json"));
    const name = typeof manifest?.name === "string" ? manifest.name : undefined;
    if (name !== undefined && seenNames.has(name)) continue;
    const loaded = await loadPackage(directory);
    if (loaded === undefined) continue;
    if (seenNames.has(loaded.name)) continue;
    seenNames.add(loaded.name);
    packages.push(loaded);
  }
  packages.sort((left, right) => left.name.localeCompare(right.name));
  const resources = packages.flatMap(
    (pkg) => pkg.descriptor.resources ?? [],
  ) as ReadonlyArray<ResourceDefinition<any, any>>;
  const credentials = packages.flatMap(
    (pkg) => pkg.descriptor.credentials ?? [],
  ) as ReadonlyArray<CredentialDefinition<any, any>>;
  return { packages, resources, credentials };
};
