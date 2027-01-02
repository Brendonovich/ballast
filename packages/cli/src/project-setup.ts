import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findPackageRoot } from "./dependencies.ts";
import { normalizeVersion } from "./migrations.ts";
import { cliVersion } from "./version.ts";

const projectMetadataPath = (projectRoot: string): string =>
  join(projectRoot, ".ballast", "project.json");
const generatedTsconfigPath = (projectRoot: string): string =>
  join(projectRoot, ".ballast", "tsconfig.generated.json");
const generatedAgentsPath = (projectRoot: string): string =>
  join(projectRoot, ".ballast", "AGENTS.md");
const rootTsconfigPath = (projectRoot: string): string => join(projectRoot, "tsconfig.json");
const rootAgentsPath = (projectRoot: string): string => join(projectRoot, "AGENTS.md");

const generatedTsconfigReference = "./.ballast/tsconfig.generated.json";

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const exportTypesTarget = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record["types"] === "string") return record["types"];
  if (typeof record["import"] === "string") return record["import"];
  return undefined;
};

const addScopedTypePaths = (
  modules: string,
  scope: string,
  paths: Record<string, ReadonlyArray<string>>,
): void => {
  const scopeDir = join(modules, scope);
  if (!existsSync(scopeDir)) return;
  for (const entry of readdirSync(scopeDir)) {
    const packageDir = join(scopeDir, entry);
    const manifest = readJson(join(packageDir, "package.json"));
    if (manifest === undefined) continue;
    const name =
      typeof manifest["name"] === "string" && manifest["name"].length > 0
        ? manifest["name"]
        : `${scope}/${entry}`;
    const exportsValue = manifest["exports"];
    const entries: ReadonlyArray<readonly [string, unknown]> =
      typeof exportsValue === "object" && exportsValue !== null && !Array.isArray(exportsValue)
        ? Object.entries(exportsValue as Record<string, unknown>)
        : [["." , manifest["types"] ?? manifest["main"]]];
    for (const [subpath, value] of entries) {
      const target = exportTypesTarget(value);
      if (target === undefined) continue;
      const resolved = join(packageDir, target);
      if (!existsSync(resolved)) continue;
      const specifier = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//, "")}`;
      paths[specifier] = [resolved];
    }
  }
};

const sdkTypeRoot = (projectRoot: string): {
  readonly paths?: Record<string, ReadonlyArray<string>>;
  readonly typeRoots?: ReadonlyArray<string>;
} => {
  const sdkDir = process.env.BALLAST_SDK_DIR;
  if (sdkDir === undefined || sdkDir.length === 0) return {};
  const modules = join(sdkDir, "node_modules");
  if (!existsSync(modules)) return {};
  const paths: Record<string, ReadonlyArray<string>> = {};
  addScopedTypePaths(modules, "@ballast", paths);
  addScopedTypePaths(modules, "@sceneify", paths);
  const effectTarget = join(modules, "effect", "dist", "index.d.ts");
  if (existsSync(effectTarget)) paths["effect"] = [effectTarget];
  const effectDist = join(modules, "effect", "dist");
  if (existsSync(effectDist)) {
    paths["effect/*"] = [
      join(effectDist, "*.d.ts"),
      join(effectDist, "*", "index.d.ts"),
    ];
  }
  const typeRoots = [
    join(projectRoot, "node_modules", "@types"),
    join(modules, "@types"),
  ].filter((candidate) => existsSync(candidate));
  return {
    ...(Object.keys(paths).length === 0 ? {} : { paths }),
    ...(typeRoots.length === 0 ? {} : { typeRoots }),
  };
};

const generatedTsconfig = (projectRoot: string): Record<string, unknown> => {
  const sdk = sdkTypeRoot(projectRoot);
  return {
    compilerOptions: {
      target: "ES2024",
      module: "ESNext",
      moduleResolution: "bundler",
      lib: ["ES2024"],
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      ...(sdk.paths === undefined ? {} : { paths: sdk.paths }),
      ...(sdk.typeRoots === undefined
        ? {}
        : { typeRoots: sdk.typeRoots, types: ["node"] }),
    },
    include: ["../**/*.ts"],
    exclude: ["../node_modules", "../dist", "../.ballast", "../artifacts"],
  };
};

const rootTsconfig = (): Record<string, unknown> => ({
  extends: generatedTsconfigReference,
  include: ["**/*.ts"],
  exclude: ["node_modules", "dist", ".ballast", "artifacts"],
});

const rootConfigExtendsGenerated = (config: Record<string, unknown>): boolean => {
  const extendsValue = config["extends"];
  if (typeof extendsValue === "string") return extendsValue === generatedTsconfigReference;
  return (
    Array.isArray(extendsValue) &&
    extendsValue.some((entry) => entry === generatedTsconfigReference)
  );
};

const ensureRootTsconfig = (projectRoot: string): void => {
  const file = rootTsconfigPath(projectRoot);
  if (!existsSync(file)) {
    writeFileSync(file, JSON.stringify(rootTsconfig(), null, 2) + "\n");
    return;
  }
  const existing = readJson(file);
  if (existing === undefined || rootConfigExtendsGenerated(existing)) return;
  const existingExtends = existing["extends"];
  existing["extends"] =
    existingExtends === undefined
      ? generatedTsconfigReference
      : typeof existingExtends === "string"
        ? [generatedTsconfigReference, existingExtends]
        : Array.isArray(existingExtends)
          ? [generatedTsconfigReference, ...existingExtends]
          : generatedTsconfigReference;
  writeFileSync(file, JSON.stringify(existing, null, 2) + "\n");
};

const agentsBase = [
  "# Ballast project",
  "",
  "This is a Ballast 2 project. Scripts default-export",
  "`Ballast.script(function* () { ... })` from `@ballast/core`.",
  "",
  "## Workflow",
  "",
  "1. Run `ballast check <script.ts>` after every edit and follow every diagnostic.",
  "2. Use `ballast plan`, `ballast preflight`, `ballast schema` and `ballast run`",
  "   to validate, regenerate config schemas and run scripts.",
  "3. Run `ballast install` to install project dependencies and refresh generated",
  "   project files.",
  "4. Keep resource config under `resources` in `ballast.config.json` next to the",
  "   script and point `$schema` at the generated config schema.",
  "",
  "## Rules",
  "",
  "- Script init only declares resources, subscriptions, artifacts, stores and",
  "  APIs; it must not perform I/O. Return one runtime Effect from init. Use",
  "  `Effect.void` for declaration-only scripts and `Effect.never` for API-only",
  "  services that must stay alive. Compose concurrent branches with",
  '  `Effect.all([...], { concurrency: "unbounded" })` and provide shared layers',
  "  once around the whole returned program.",
  "- Prefer Ballast resources (OBS, Twitch, WebSocket servers, artifacts, API,",
  "  counters) over direct platform APIs.",
  "- Import package APIs as namespaces (for example",
  '  `import * as OBS from "@ballast/obs"`, `import * as Twitch from "@ballast/twitch"`,',
  '  `import * as LIFX from "@ballast/lifx"`, `import * as WebSocket from "@ballast/websocket"`).',
  "  Packages expose named exports, not grouped object exports.",
  "- Subscriptions are declared in init and handled with `handle.forEach(...)`",
  "  inside the returned runtime Effect. `.list()` is runtime-only.",
  "- Scripts import only `effect`, `@ballast/*` and `@sceneify/*`.",
  "  Direct Node/browser/global capabilities are rejected by lint: use Effect",
  "  APIs for HTTP (`effect/http`), shell commands (`effect/process`), sockets",
  "  (`effect/socket`), logging (`Effect.log`), scheduling (`Effect.sleep` /",
  "  `Schedule`) and schemas.",
  "  `@effect/platform*` and `ws` are runtime-provided/internal.",
  "- Do not edit `.ballast/tsconfig.generated.json` or `.ballast/AGENTS.md`;",
  "  they are generated. Keep the project root `tsconfig.json` extending the",
  "  generated config.",
  "",
].join("\n");

const agentsReference = (projectRoot: string): string => {
  const manifest = readJson(join(projectRoot, "package.json"));
  const name =
    typeof manifest?.["name"] === "string" && manifest["name"].length > 0
      ? manifest["name"]
      : basename(projectRoot);
  return [
    `# ${name}`,
    "",
    "See [.ballast/AGENTS.md](.ballast/AGENTS.md) for Ballast project instructions.",
    "",
  ].join("\n");
};

const ensureAgents = (projectRoot: string): void => {
  writeFileSync(generatedAgentsPath(projectRoot), agentsBase);
  const rootFile = rootAgentsPath(projectRoot);
  if (!existsSync(rootFile)) {
    writeFileSync(rootFile, agentsReference(projectRoot));
    return;
  }
  const existing = readFileSync(rootFile, "utf8");
  if (existing.includes(".ballast/AGENTS.md")) return;
  const separator = existing.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(
    rootFile,
    existing +
      separator +
      "## Ballast\n\nSee [.ballast/AGENTS.md](.ballast/AGENTS.md) for Ballast project instructions.\n",
  );
};

/** Write/refresh Ballast-managed project config files at the project root. */
export const ensureProjectSetup = (
  projectRoot: string,
  version: string = cliVersion,
): void => {
  mkdirSync(join(projectRoot, ".ballast"), { recursive: true });
  writeFileSync(
    projectMetadataPath(projectRoot),
    JSON.stringify({ ballastVersion: version }, null, 2) + "\n",
  );
  writeFileSync(
    generatedTsconfigPath(projectRoot),
    JSON.stringify(generatedTsconfig(projectRoot), null, 2) + "\n",
  );
  ensureRootTsconfig(projectRoot);
  ensureAgents(projectRoot);
};

/** Read the Ballast CLI version stamped into `.ballast/project.json`, if any. */
export const readProjectVersion = (projectRoot: string): string | undefined => {
  const metadata = readJson(projectMetadataPath(projectRoot));
  const value = metadata?.["ballastVersion"];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

export type ProjectVersionMismatch =
  | {
      readonly kind: "mismatch";
      readonly recorded: string | undefined;
      readonly current: string;
    }
  | { readonly kind: "legacy"; readonly current: string };

/**
 * Compare project files with the running CLI version. Returns `undefined` when
 * the project is current or has never been set up by Ballast.
 */
export const projectVersionMismatch = (
  projectRoot: string,
  currentVersion: string = cliVersion,
): ProjectVersionMismatch | undefined => {
  if (existsSync(projectMetadataPath(projectRoot))) {
    const recorded = readProjectVersion(projectRoot);
    if (recorded === undefined) {
      return { kind: "mismatch", recorded: undefined, current: currentVersion };
    }
    if (normalizeVersion(recorded) !== normalizeVersion(currentVersion)) {
      return { kind: "mismatch", recorded, current: currentVersion };
    }
    return undefined;
  }
  if (existsSync(generatedTsconfigPath(projectRoot))) {
    return { kind: "legacy", current: currentVersion };
  }
  return undefined;
};

/** Build the stderr warning message for project/CLI version skew, if any. */
export const projectVersionWarning = (
  projectRoot: string,
  currentVersion: string = cliVersion,
): string | undefined => {
  const mismatch = projectVersionMismatch(projectRoot, currentVersion);
  if (mismatch === undefined) return undefined;
  const detail =
    mismatch.kind === "legacy"
      ? `Project files in ${projectRoot} were generated by an older Ballast version.`
      : mismatch.recorded === undefined
        ? `Project metadata in ${projectRoot} does not record a Ballast version.`
        : `Project files in ${projectRoot} were generated by Ballast ${mismatch.recorded}, but this CLI is ${mismatch.current}.`;
  return `${detail} Run \`ballast install\` to refresh project files and \`ballast migrate\` to read the migration guide.`;
};

/** Print a non-fatal project version skew warning to stderr. */
export const warnProjectVersionSkew = (
  projectRoot: string,
  currentVersion: string = cliVersion,
): void => {
  const warning = projectVersionWarning(projectRoot, currentVersion);
  if (warning !== undefined) {
    process.stderr.write(`[ballast] ${warning}\n`);
  }
};

/** Warn for the project containing a script path; silently skip outside projects. */
export const warnProjectVersionForScript = (
  scriptPath: string,
  currentVersion: string = cliVersion,
): void => {
  let projectRoot: string | undefined;
  try {
    projectRoot = findPackageRoot(scriptPath);
  } catch {
    return;
  }
  if (projectRoot === undefined) return;
  warnProjectVersionSkew(projectRoot, currentVersion);
};