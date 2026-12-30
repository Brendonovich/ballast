import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Version printed when no build or repository version metadata can be found. */
export const DEV_VERSION = "0.0.0-dev";

const readText = (file: string): string | undefined => {
  try {
    const text = readFileSync(file, "utf8").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
};

/** Resolve the CLI version from the bundle manifest or repository VERSION file. */
export const resolveCliVersion = (
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string => {
  const manifest = readText(path.join(moduleDir, "version.json"));
  if (manifest !== undefined) {
    try {
      const parsed = JSON.parse(manifest) as { readonly version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // fall through to the repository VERSION file
    }
  }
  return readText(path.resolve(moduleDir, "..", "..", "..", "VERSION")) ?? DEV_VERSION;
};

export const cliVersion = resolveCliVersion();
