// External-module rules shared by the service build's rolldown configs.
//
// Rolldown calls an `external` function with both the import specifier and the
// resolved module id. Builds run on each target platform, so the resolved id
// of a workspace package is a POSIX path on Linux/macOS but a drive-letter path
// on Windows (for example D:\\a\\ballast\\ballast\\packages\\core\\src\\index.ts).
// Treating only "." and "/" as local marks the Windows path external and ships
// the build agent's path in the bundle, which the target machine cannot import.
import { isBuiltin } from "node:module";
import { isAbsolute } from "node:path";

/** True for an id that is an absolute path or file URL on any platform. */
export const isAbsoluteSpecifier = (id) =>
  isAbsolute(id) ||
  /^[A-Za-z]:[\\/]/.test(id) ||
  id.startsWith("\\\\") ||
  id.startsWith("file:");

/** True for an id that points at a file rather than at a package. */
export const isLocalSpecifier = (id) => id.startsWith(".") || isAbsoluteSpecifier(id);

/**
 * Integration entries bundle @ballast/* workspace sources and leave npm
 * packages external; their dependency closure is staged next to the service.
 */
export const integrationExternal = (id) =>
  isBuiltin(id) ||
  id === "effect" ||
  id.startsWith("effect/") ||
  (!isLocalSpecifier(id) && !id.startsWith("@ballast/"));
