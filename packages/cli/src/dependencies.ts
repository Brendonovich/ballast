import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const isServiceOwned = (name: string): boolean => name.startsWith("@ballast/");

/** Walk up from a script path to the nearest directory containing package.json. */
export const findPackageRoot = (scriptPath: string): string | undefined => {
  let current = dirname(resolve(scriptPath));
  while (true) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
};

interface PackageManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
}

const readManifest = (root: string): PackageManifest | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as PackageManifest;
  } catch {
    return undefined;
  }
};

export const missingProjectDependencies = (scriptPath: string): readonly string[] => {
  const root = findPackageRoot(scriptPath);
  if (root === undefined) return [];
  const manifest = readManifest(root);
  if (manifest?.dependencies === undefined) return [];
  return Object.keys(manifest.dependencies)
    .filter((name) => !isServiceOwned(name))
    .filter((name) => !existsSync(join(root, "node_modules", ...name.split("/"), "package.json")));
};

export const checkProjectDependencies = (scriptPath: string): void => {
  const missing = missingProjectDependencies(scriptPath);
  if (missing.length === 0) return;
  const root = findPackageRoot(scriptPath) ?? dirname(resolve(scriptPath));
  throw new Error(
    `Missing project dependencies: ${missing.join(", ")}. Run "ballast install" in ${root} first.`,
  );
};
