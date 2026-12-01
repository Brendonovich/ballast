// Build the staged service directory consumed by apps/desktop:
//   main.mjs, plan-worker.mjs, web/, version.json, node_modules/ (runtime deps)
// Run with `pnpm --filter @ballast/cli build:service`.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { access, cp, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { integrationExternal, isAbsoluteSpecifier } from "./bundle-external.mjs";
import { serviceContentHash } from "./service-version.mjs";

const agentRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(agentRoot, "../..");
const outDir = join(agentRoot, "dist-service");
const requireFromAgent = createRequire(join(agentRoot, "package.json"));

// The cloud a packaged service defaults to when nothing is configured (config.ts
// defaultCloudUrl). CI passes the URL of the deployment made from the dev branch;
// local builds leave it unset and fall back to the dev cloud in source.
const cloudUrl = (process.env.BALLAST_CLOUD_URL ?? "").trim().replace(/\/+$/, "");
if (cloudUrl !== "") {
  let parsed;
  try {
    parsed = new URL(cloudUrl);
  } catch {
    throw new Error("BALLAST_CLOUD_URL must be an http(s) URL, not " + cloudUrl);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error("BALLAST_CLOUD_URL must be an http(s) URL, not " + cloudUrl);
}
const cloudDefine =
  cloudUrl === "" ? {} : { __BALLAST_CLOUD_URL__: JSON.stringify(cloudUrl) };

const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

// Resolve the package directory from node_modules paths rather than
// require.resolve(name): some packages (e.g. @typescript/native-preview) have
// no "." export, so resolving the bare name throws ERR_PACKAGE_PATH_NOT_EXPORTED.
const packageRootFor = async (request, name) => {
  const segments = name.split("/");
  for (const base of request.resolve.paths(name) ?? []) {
    const candidate = join(base, ...segments);
    try {
      const pkg = JSON.parse(await readFile(join(candidate, "package.json"), "utf8"));
      if (pkg.name === name) {
        const source = await realpath(candidate);
        // Keep pnpm's virtual-store location for file: packages. Resolving all
        // the way to their source would hide the dependencies installed next
        // to the package in .pnpm; ordinary workspace links still use source.
        try {
          const installed = resolve(dirname(candidate), await readlink(candidate));
          if (installed.split(/[\\/]/).includes(".pnpm")) return installed;
        } catch {
          // Not a symlink.
        }
        return source;
      }
    } catch {
      // not installed at this level
    }
  }
  let current = dirname(request.resolve(name));
  while (true) {
    try {
      const pkg = JSON.parse(await readFile(join(current, "package.json"), "utf8"));
      if (pkg.name === name) return current;
    } catch {
      // keep walking up
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`Could not find package root for ${name}`);
    current = parent;
  }
};

const packageRoot = (name) => packageRootFor(requireFromAgent, name);

const skipPath = (source) => {
  const name = basename(source);
  return name === "node_modules" || name === ".alchemy" || name === "test" || name === "tests";
};

const copyPackage = async (name, destination = name) => {
  const source = await packageRoot(name);
  const target = join(outDir, "node_modules", destination);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, {
    recursive: true,
    dereference: true,
    filter: (path) => path === source || !skipPath(path),
  });
};

const copyFrom = async (source, destination) => {
  const target = join(outDir, "node_modules", destination);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, dereference: true });
};

const copyWorkspacePackage = async (name, sourceDir) => {
  const target = join(outDir, "node_modules", name);
  await mkdir(dirname(target), { recursive: true });
  await cp(sourceDir, target, {
    recursive: true,
    dereference: true,
    filter: (path) =>
      path === sourceDir ||
      (!skipPath(path) && basename(path) !== "dist"),
  });
};

/**
 * A bundle must never keep a file-path import: it would refer to the machine
 * that built it. Bare npm imports stay external by design.
 */
const assertNoAbsoluteImports = (input, chunk) => {
  const absolute = [...chunk.imports, ...chunk.dynamicImports].filter(isAbsoluteSpecifier);
  if (absolute.length > 0) {
    throw new Error(`Bundling ${input} left absolute imports: ${absolute.join(", ")}`);
  }
};

const bundle = async (input, output, options = {}) => {
  const build = await rolldown({
    input,
    platform: "node",
    external: options.external ?? [],
    ...(Object.keys(cloudDefine).length === 0 ? {} : { transform: { define: cloudDefine } }),
    onwarn(warning) {
      if (warning.code === "UNRESOLVED_IMPORT" || warning.code === "CIRCULAR_DEPENDENCY") return;
      console.warn(`[build-service] ${warning.message}`);
    },
  });
  try {
    const result = await build.generate({
      format: "esm",
      codeSplitting: false,
      minify: false,
      sourcemap: false,
    });
    const chunk = result.output.find((item) => item.type === "chunk");
    if (chunk === undefined) throw new Error(`Rolldown produced no chunk for ${input}`);
    assertNoAbsoluteImports(input, chunk);
    const code = options.rewrite === undefined ? chunk.code : options.rewrite(chunk.code);
    await writeFile(output, code, "utf8");
    return code.length;
  } finally {
    await build.close();
  }
};

await rm(outDir, { recursive: true, force: true });
await mkdir(join(outDir, "node_modules", "@ballast"), { recursive: true });

// Shared packages stay external: the service and the dynamically loaded
// integration drivers must see the same module instances (Effect tags,
// streams, deferreds and the core service classes are identity-sensitive).
// Only effect is external in the shared sense: it is the one library whose
// module identity matters across the service/driver boundary (streams,
// deferreds, pubsubs, scopes). @ballast/* is inlined on both sides; it carries
// no cross-boundary module identity, and npm ships effect as compiled JS while
// our workspace packages are TS source, which Node will not import.
const sharedServiceExternal = (id) =>
  id === "rolldown" ||
  id === "ws" ||
  id === "effect" ||
  id.startsWith("effect/");

const mainBytes = await bundle(join(agentRoot, "src", "bin.ts"), join(outDir, "main.mjs"), {
  external: sharedServiceExternal,
  rewrite: (code) => code.replaceAll("./plan-worker.ts", "./plan-worker.mjs"),
});
const workerBytes = await bundle(
  join(repoRoot, "packages", "planner", "src", "plan-worker.ts"),
  join(outDir, "plan-worker.mjs"),
  { external: ["rolldown"] },
);

await copyPackage("effect");
await copyPackage("solid-js");
await copyPackage("@solidjs/web");
{
  const solidRequire = createRequire(join(await packageRoot("solid-js"), "package.json"));
  await copyFrom(await packageRootFor(solidRequire, "@solidjs/signals"), "@solidjs/signals");
  const webRequire = createRequire(join(await packageRoot("@solidjs/web"), "package.json"));
  for (const name of ["csstype", "seroval", "seroval-plugins"]) {
    await copyFrom(await packageRootFor(webRequire, name), name);
  }
}
await copyPackage("ws");
await copyPackage("rolldown");
await copyPackage("@typescript/native-preview");
{
  const previewRoot = await packageRoot("@typescript/native-preview");
  const platformName = `${process.platform}-${process.arch}`;
  const platformPackage = `native-preview-${platformName}`;
  const platformRoot = await packageRootFor(
    createRequire(join(previewRoot, "package.json")),
    `@typescript/${platformPackage}`,
  );
  await copyFrom(platformRoot, join("@typescript", platformPackage));
}
await copyPackage("@types/node");
{
  const source = join(repoRoot, "node_modules", ".bin", "tsgo");
  const target = join(outDir, "node_modules", ".bin", "tsgo");
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target);
}
{
  const rolldownRoot = await packageRoot("rolldown");
  const pnpmModules = dirname(rolldownRoot);
  for (const name of ["@rolldown/pluginutils", "@oxc-project/types"]) {
    await copyFrom(join(pnpmModules, name), name);
  }
  const bindingsDir = join(pnpmModules, "@rolldown");
  for (const entry of await readdir(bindingsDir)) {
    if (!entry.startsWith("binding-")) continue;
    await copyFrom(join(bindingsDir, entry), join("@rolldown", entry));
  }
}
await copyWorkspacePackage("@ballast/core", join(repoRoot, "packages", "core"));
await copyWorkspacePackage("@ballast/planner", join(repoRoot, "packages", "planner"));
/**
 * Integration packages are discovered, never listed: any directory under
 * packages/integrations is shipped for script resolution, and any package that
 * opts in with the `ballast.integration` field is also compiled for the
 * service's runtime registry.
 */
const integrationPackages = async () => {
  const root = join(repoRoot, "packages", "integrations");
  const packages = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    let pkg;
    try {
      pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    } catch {
      continue;
    }
    packages.push({
      directory,
      name: pkg.name ?? entry.name,
      entry: typeof pkg.ballast?.integration === "string" ? pkg.ballast.integration : undefined,
    });
  }
  return packages;
};

const integrations = await integrationPackages();
for (const pkg of integrations) {
  await copyWorkspacePackage(pkg.name, pkg.directory);
}

/**
 * Compile each integration's registry entry into dist-service/integrations.
 * Everything shared stays external so the driver and the service resolve the
 * same module instance from dist-service/node_modules: Effect service tags,
 * streams and deferreds only work across the boundary when there is one copy.
 */
// Integration packages own their npm dependencies. Bundle their workspace
// TypeScript sources, but leave bare npm imports external and stage the full
// dependency closure below. This needs no package-specific external list.
// The rule lives in bundle-external.mjs because rolldown also passes resolved
// absolute ids to it, and a Windows build must not mistake those for packages.
for (const pkg of integrations) {
  if (pkg.entry === undefined) continue;
  const directory = join(outDir, "integrations", basename(pkg.directory));
  await mkdir(directory, { recursive: true });
  const build = await rolldown({
    input: join(pkg.directory, pkg.entry),
    platform: "node",
    external: integrationExternal,
    onwarn() {},
  });
  const output = await build.generate({ format: "esm", minify: "dce-only", codeSplitting: false });
  await build.close();
  const chunk = output.output.find((item) => item.type === "chunk");
  if (chunk === undefined) throw new Error("No chunk for " + pkg.name);
  // @ballast/* is inlined into every integration, and a file-path import would
  // only resolve on the machine that built it. Fail the build instead of
  // publishing a service whose drivers cannot load (dev-29 shipped D:\a\...).
  const leaked = [...chunk.imports, ...chunk.dynamicImports].filter(
    (id) => isAbsoluteSpecifier(id) || id.startsWith("@ballast/"),
  );
  if (leaked.length > 0) {
    throw new Error(
      `Integration ${pkg.name} left unresolved imports: ${leaked.join(", ")}`,
    );
  }
  await writeFile(join(directory, "integration.mjs"), chunk.code);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify(
      {
        name: pkg.name,
        type: "module",
        ballast: { integration: "./integration.mjs" },
      },
      null,
      2,
    ) + "\n",
  );
}

await copyWorkspacePackage("@ballast/cloud-protocol", join(repoRoot, "packages", "cloud-protocol"));
await copyWorkspacePackage("@ballast/agent-protocol", join(repoRoot, "packages", "agent-protocol"));
await copyWorkspacePackage("@ballast/artifact", join(repoRoot, "packages", "artifact"));

/**
 * Copy an npm dependency and its transitive dependencies into the stage.
 * The first copy of a name owns the top-level slot; a second version of the
 * same name is nested under its dependent package so Node's resolver keeps
 * both. This keeps the installer's Arborist/pacote tree intact without a
 * package manager in the packaged app.
 */
const copyDependencyClosure = async (names) => {
  const owners = new Map();
  const queue = names.map((entry) =>
    typeof entry === "string"
      ? { name: entry, request: requireFromAgent, parent: outDir }
      : entry,
  );
  while (queue.length > 0) {
    const entry = queue.shift();
    if (entry === undefined) break;
    let source;
    try {
      source = await packageRootFor(entry.request, entry.name);
    } catch {
      // Optional/platform-specific dependency that is not installed here.
      continue;
    }
    const destination = join(entry.parent, "node_modules", entry.name);
    if (owners.has(entry.name) && owners.get(entry.name) !== source) {
      // Keep a conflicting version next to its dependent.
      const nested = join(destination);
      if (!(await exists(join(nested, "package.json")))) {
        await mkdir(dirname(nested), { recursive: true });
        await cp(source, nested, {
          recursive: true,
          dereference: true,
          filter: (path) => path === source || (basename(path) !== "node_modules" && basename(path) !== "test" && basename(path) !== "tests"),
        });
      }
      queueDependencies(source, nested);
      continue;
    }
    if (owners.has(entry.name)) {
      if (owners.get(entry.name) === source) continue;
    }
    owners.set(entry.name, source);
    if (!(await exists(join(destination, "package.json")))) {
      await mkdir(dirname(destination), { recursive: true });
      await cp(source, destination, {
        recursive: true,
        dereference: true,
        filter: (path) => path === source || (basename(path) !== "node_modules" && basename(path) !== "test" && basename(path) !== "tests"),
      });
    }
    queueDependencies(source, destination);
  }

  function queueDependencies(source, destination) {
    queue.push(...dependencyNames(source).map((name) => ({
      name,
      request: createRequire(join(source, "package.json")),
      parent: destination,
    })));
  }

  function dependencyNames(source) {
    try {
      const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      return [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
      ];
    } catch {
      return [];
    }
  }
};

const integrationDependencies = integrations.flatMap((pkg) => {
  const manifest = JSON.parse(readFileSync(join(pkg.directory, "package.json"), "utf8"));
  const request = createRequire(join(pkg.directory, "package.json"));
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ].map((name) => ({ name, request, parent: outDir }));
});

await copyDependencyClosure([
  ...integrationDependencies,
  "@npmcli/arborist",
  "@npmcli/config",
  "npm-package-arg",
  "pacote",
]);

// Native packages use different prefixes for the same platform directories.
// Prune by the platform suffix, without naming any integration or dependency.
const pruneForeignPrebuilds = async (directory) => {
  const platform = `${process.platform}-${process.arch}`;
  const platformDirectory = /(?:^|-)(?:darwin|linux|win32)-[a-z0-9_]+(?:-|$)/;
  const visit = async (parent) => {
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(parent, entry.name);
      if (entry.name !== "prebuilds") {
        await visit(path);
        continue;
      }
      for (const prebuild of await readdir(path)) {
        if (
          platformDirectory.test(prebuild) &&
          prebuild !== platform &&
          !prebuild.endsWith(`-${platform}`)
        ) {
          await rm(join(path, prebuild), { recursive: true, force: true });
        }
      }
    }
  };
  await visit(directory);
};
await pruneForeignPrebuilds(join(outDir, "node_modules"));

const webDist = join(repoRoot, "apps", "web", "dist");
await mkdir(join(outDir, "web"), { recursive: true });
if (await exists(join(webDist, "index.html"))) {
  await cp(webDist, join(outDir, "web"), { recursive: true, dereference: true });
} else {
  await writeFile(
    join(outDir, "web", "index.html"),
    "<!doctype html><title>Ballast</title><h1>Ballast</h1><p>The web UI was not built.</p>\n",
    "utf8",
  );
}

// The desktop never overwrites a staged version, and replaces a running
// service only when versions differ. Hash the whole staged tree (including
// copied @ballast type sources and node_modules) so a type-only change also
// produces a new version instead of reusing a stale stage.
const contentHash = () => serviceContentHash(outDir);

const configSource = await readFile(join(agentRoot, "src", "service", "config.ts"), "utf8");
const detectedVersion = /AGENT_VERSION = "([^"]+)"/.exec(configSource)?.[1];
const version =
  process.env.BALLAST_SERVICE_VERSION ?? `${detectedVersion ?? "0.0.0"}+${await contentHash()}`;
await writeFile(
  join(outDir, "version.json"),
  `${JSON.stringify({ version }, null, 2)}\n`,
  "utf8",
);

console.log(
  `[build-service] ${outDir} (main ${mainBytes} bytes, plan-worker ${workerBytes} bytes, version ${version})` +
    (cloudUrl === "" ? "" : `, cloud ${cloudUrl}`),
);
