import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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

const generatedTsconfig = (projectRoot: string): Record<string, unknown> => {
  const typeRoots = join(projectRoot, "node_modules", "@types");
  const hasTypeRoots = existsSync(typeRoots);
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
      ...(hasTypeRoots ? { typeRoots: [typeRoots], types: ["node"] } : {}),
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
  "   script and point `$schema` at the generated schema under `.ballast/`.",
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
  "- Subscriptions are declared in init and handled with `handle.forEach(...)`",
  "  inside the returned runtime Effect. `.list()` is runtime-only.",
  "- Scripts import packages installed in this project. Direct Node/browser/global",
  "  capabilities are rejected by lint: use Effect APIs for HTTP",
  "  (`effect/http`), shell commands (`effect/process`), sockets",
  "  (`effect/socket`), logging (`Effect.log`), scheduling (`Effect.sleep` /",
  "  `Schedule`) and schemas. Ballast does not",
  "  provide packages at runtime; add any integration package you import with",
  "  pnpm and run `ballast install`.",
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

const BASE_EFFECT_VERSION = "4.1.7";

/**
 * Prepare a regular Node project manifest before installing dependencies.
 * Ballast projects use ESM and always depend directly on the base runtime
 * packages. Missing base JSR/npm packages are returned as pnpm add specifiers
 * so the package manager resolves and records their versions.
 */
export const baseProjectPackagesToAdd = (
  projectRoot: string,
  coreVersion: string,
): ReadonlyArray<string> => {
  const file = join(projectRoot, "package.json");
  const manifest = readJson(file);
  if (manifest === undefined) {
    throw new Error(`Invalid project package.json: ${file}`);
  }
  let changed = false;
  if (manifest["type"] === undefined) {
    manifest["type"] = "module";
    changed = true;
  }
  if (changed) {
    writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  }
  const sections = ["dependencies", "devDependencies", "optionalDependencies"];
  const declared = new Set<string>();
  for (const section of sections) {
    const value = manifest[section];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    for (const name of Object.keys(value as Record<string, unknown>)) declared.add(name);
  }
  const missing: Array<string> = [];
  if (!declared.has("@ballast/core")) missing.push(`jsr:@ballast/core@${coreVersion}`);
  if (!declared.has("effect")) missing.push(`effect@${BASE_EFFECT_VERSION}`);
  return missing;
};

/** Write/refresh Ballast-managed project config files at the project root. */
export const ensureProjectSetup = (projectRoot: string): void => {
  mkdirSync(join(projectRoot, ".ballast"), { recursive: true });
  writeFileSync(
    generatedTsconfigPath(projectRoot),
    JSON.stringify(generatedTsconfig(projectRoot), null, 2) + "\n",
  );
  ensureRootTsconfig(projectRoot);
  ensureAgents(projectRoot);
};