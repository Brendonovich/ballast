import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GUIDE_FILE = /^MIGRATION(?:-.+)?\.md$/;
const VERSIONED_GUIDE = /^MIGRATION-(.+)\.md$/;
const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/;

export type MigrationCatalog = {
  readonly directory: string | undefined;
  readonly guides: ReadonlyArray<string>;
};

/** Normalize a user-supplied version by trimming whitespace and a leading `v`. */
export const normalizeVersion = (version: string): string => {
  const trimmed = version.trim();
  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
};

/** Extract `major.minor` from a version such as `0.3.0` or `0.4.0-dev.1`. */
export const minorVersion = (version: string): string | undefined => {
  const match = VERSION_PATTERN.exec(normalizeVersion(version));
  if (match === null) return undefined;
  return `${match[1]}.${match[2]}`;
};

/** Return the version part of a `MIGRATION-<version>.md` filename. */
export const migrationGuideVersion = (fileName: string): string | undefined =>
  VERSIONED_GUIDE.exec(fileName)?.[1];

/** List migration guide filenames in a directory, sorted for stable output. */
export const listMigrationGuides = (directory: string): ReadonlyArray<string> => {
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(directory);
  } catch {
    return [];
  }
  return entries.filter((entry) => GUIDE_FILE.test(entry)).sort();
};

/**
 * Pick the guide for a version: exact `MIGRATION-<version>.md` first, then the
 * `MIGRATION-<major>.<minor>.md` guide covering the release line.
 */
export const resolveMigrationGuideName = (
  version: string,
  guides: ReadonlyArray<string>,
): string | undefined => {
  const available = new Set(guides);
  const normalized = normalizeVersion(version);
  if (normalized.length === 0) return undefined;
  const exact = `MIGRATION-${normalized}.md`;
  if (available.has(exact)) return exact;
  const minor = minorVersion(normalized);
  if (minor === undefined) return undefined;
  const fallback = `MIGRATION-${minor}.md`;
  return available.has(fallback) ? fallback : undefined;
};

const isDirectory = (candidate: string): boolean => {
  if (!existsSync(candidate)) return false;
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

/** Locations checked for migration guides: bundle `migrations/` first, then repo root. */
export const migrationsDirectoryCandidates = (moduleDir: string): ReadonlyArray<string> => [
  path.join(moduleDir, "migrations"),
  path.resolve(moduleDir, "..", "..", ".."),
];

export const findMigrationsDirectory = (moduleDir: string): string | undefined => {
  for (const candidate of migrationsDirectoryCandidates(moduleDir)) {
    if (isDirectory(candidate) && listMigrationGuides(candidate).length > 0) {
      return candidate;
    }
  }
  return undefined;
};

/** Load the bundled (or source-tree) migration guides for a module directory. */
export const loadMigrationCatalog = (
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): MigrationCatalog => {
  const directory = findMigrationsDirectory(moduleDir);
  return {
    directory,
    guides: directory === undefined ? [] : listMigrationGuides(directory),
  };
};

/** Read and resolve the migration guide for a version, if one exists. */
export const guideForVersion = (
  catalog: MigrationCatalog,
  version: string,
): { readonly file: string; readonly content: string } | undefined => {
  const file = resolveMigrationGuideName(version, catalog.guides);
  if (file === undefined || catalog.directory === undefined) return undefined;
  const content = readFileSync(path.join(catalog.directory, file), "utf8");
  return { file, content };
};
