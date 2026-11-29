import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoadedIntegration } from "./module.ts";

interface PackageFields {
  readonly name?: string;
  readonly main?: string;
  readonly exports?: Readonly<Record<string, unknown>>;
}

const entryFor = (
  fields: PackageFields,
  directory: string,
  subpath: string,
): string | undefined => {
  const raw = subpath === "." ? (fields.exports?.["."] ?? fields.main) : fields.exports?.[subpath];
  return typeof raw === "string" ? join(directory, raw) : undefined;
};

/**
 * Resolve a bare import against the discovered integration packages. A project
 * without node_modules still gets an integration's script API: the package
 * the service loaded its driver from also carries the declarations.
 */
export const resolvePackageImport = (
  loaded: ReadonlyArray<Pick<LoadedIntegration, "directory" | "packageName">>,
  source: string,
): string | undefined => {
  for (const pkg of loaded) {
    let fields: PackageFields;
    try {
      fields = JSON.parse(
        readFileSync(join(pkg.directory, "package.json"), "utf8"),
      ) as PackageFields;
    } catch {
      continue;
    }
    const name = fields.name ?? pkg.packageName;
    if (source === name) return entryFor(fields, pkg.directory, ".");
    if (source.startsWith(name + "/")) {
      return entryFor(fields, pkg.directory, "./" + source.slice(name.length + 1));
    }
  }
  return undefined;
};
