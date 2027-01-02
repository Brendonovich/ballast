import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Version printed when no build or repository version metadata can be found. */
export const DEV_VERSION = "0.0.0-dev";

/** Parse the `{ version, target }` manifest written next to a built bundle entry. */
export const parseBundleVersion = (text: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const version = (parsed as { version?: unknown }).version;
  if (typeof version !== "string") return undefined;
  const trimmed = version.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Read the version from `<bundleDir>/version.json`, if present and valid. */
export const readBundleVersion = (bundleDir: string): string | undefined => {
  let text: string;
  try {
    text = readFileSync(path.join(bundleDir, "version.json"), "utf8");
  } catch {
    return undefined;
  }
  return parseBundleVersion(text);
};

/** Read a plain-text `VERSION` file, if present and non-empty. */
export const readVersionFile = (versionPath: string): string | undefined => {
  try {
    const version = readFileSync(versionPath, "utf8").trim();
    return version.length > 0 ? version : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Version metadata locations checked for a running module directory.
 *
 * A built bundle has `main.mjs` and `version.json` at the bundle root. In the
 * source tree the module lives at `packages/cli/src/version.ts`, so the
 * repository `VERSION` file is three directories up.
 */
export const versionCandidates = (moduleDir: string): ReadonlyArray<string> => [
  path.join(moduleDir, "version.json"),
  path.resolve(moduleDir, "..", "..", "..", "VERSION"),
];

/** Resolve the version for a module directory, or `undefined` when none is found. */
export const resolveVersionFromDirectory = (moduleDir: string): string | undefined =>
  readBundleVersion(moduleDir) ??
  readVersionFile(path.resolve(moduleDir, "..", "..", "..", "VERSION"));

/** Directory containing the currently running module (bundle root or source file). */
export const moduleDirectory = (moduleUrl: string = import.meta.url): string =>
  path.dirname(fileURLToPath(moduleUrl));

/** Resolve the CLI version, falling back to `0.0.0-dev` if metadata is missing. */
export const resolveCliVersion = (moduleDir: string = moduleDirectory()): string =>
  resolveVersionFromDirectory(moduleDir) ?? DEV_VERSION;

export const cliVersion = resolveCliVersion();
