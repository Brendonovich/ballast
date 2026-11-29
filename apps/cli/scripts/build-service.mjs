// Build the staged service directory consumed by apps/desktop:
//   main.mjs, plan-worker.mjs, web/, version.json, node_modules/ (runtime deps)
// Run with `pnpm --filter @ballast/cli build:service`.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { access, cp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { serviceContentHash } from "./service-version.mjs";

const agentRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(agentRoot, "../..");
const outDir = join(agentRoot, "dist-service");
const requireFromAgent = createRequire(join(agentRoot, "package.json"));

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
      // Return the real .pnpm path; callers use its siblings (bindings, helpers).
      if (pkg.name === name) return await realpath(candidate);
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
  const target = join(outDir, "node_modules", "@ballast", name);
  await mkdir(dirname(target), { recursive: true });
  await cp(sourceDir, target, {
    recursive: true,
    dereference: true,
    filter: (path) =>
      path === sourceDir ||
      (!skipPath(path) && basename(path) !== "dist"),
  });
};

const bundle = async (input, output, options = {}) => {
  const build = await rolldown({
    input,
    platform: "node",
    external: options.external ?? [],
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
    const code = options.rewrite === undefined ? chunk.code : options.rewrite(chunk.code);
    await writeFile(output, code, "utf8");
    return code.length;
  } finally {
    await build.close();
  }
};

await rm(outDir, { recursive: true, force: true });
await mkdir(join(outDir, "node_modules", "@ballast"), { recursive: true });

const mainBytes = await bundle(join(agentRoot, "src", "bin.ts"), join(outDir, "main.mjs"), {
  external: ["rolldown", "ws", "uiohook-napi", "@julusian/midi", "@julusian/midi/lazy"],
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
await copyWorkspacePackage("core", join(repoRoot, "packages", "core"));
await copyWorkspacePackage("planner", join(repoRoot, "packages", "planner"));
await copyWorkspacePackage("fake", join(repoRoot, "packages", "integrations", "fake"));
await copyWorkspacePackage("module-obs", join(repoRoot, "packages", "integrations", "obs"));
await copyWorkspacePackage("module-sceneify", join(repoRoot, "packages", "integrations", "sceneify"));
{
  // module-sceneify builds on Sceneify; project bundles and typechecks resolve it from here.
  // Sceneify only imports obs-websocket-js for types.
  const sceneifyModuleRequire = createRequire(join(repoRoot, "packages", "integrations", "sceneify", "package.json"));
  const sceneifyRoot = await packageRootFor(sceneifyModuleRequire, "@sceneify/core-rewrite");
  const sceneifyRequire = createRequire(join(sceneifyRoot, "package.json"));
  await copyFrom(sceneifyRoot, "@sceneify/core-rewrite");
  await copyFrom(await packageRootFor(sceneifyRequire, "obs-websocket-js"), "obs-websocket-js");
}
await copyWorkspacePackage("module-twitch", join(repoRoot, "packages", "integrations", "twitch"));
await copyWorkspacePackage("module-vtube-studio", join(repoRoot, "packages", "integrations", "vtube-studio"));
await copyWorkspacePackage("module-keyboard", join(repoRoot, "packages", "integrations", "keyboard"));
await copyWorkspacePackage("module-midi", join(repoRoot, "packages", "integrations", "midi"));
await copyWorkspacePackage("module-websocket", join(repoRoot, "packages", "integrations", "websocket"));
await copyWorkspacePackage("module-http", join(repoRoot, "packages", "integrations", "http"));
{
  const keyboardRequire = createRequire(join(repoRoot, "packages", "integrations", "keyboard", "package.json"));
  const midiRequire = createRequire(join(repoRoot, "packages", "integrations", "midi", "package.json"));
  const uiohookRoot = await packageRootFor(keyboardRequire, "uiohook-napi");
  const midiRoot = await packageRootFor(midiRequire, "@julusian/midi");
  await copyFrom(uiohookRoot, "uiohook-napi");
  await copyFrom(join(dirname(uiohookRoot), "node-gyp-build"), "node-gyp-build");
  await copyFrom(midiRoot, "@julusian/midi");
  // Ship only this platform's native addons: the others are dead weight, and
  // macOS notarization requires every Mach-O file to be signed.
  const platform = `${process.platform}-${process.arch}`;
  for (const prebuilds of [
    join(outDir, "node_modules", "uiohook-napi", "prebuilds"),
    join(outDir, "node_modules", "@julusian", "midi", "prebuilds"),
  ]) {
    for (const entry of await readdir(prebuilds)) {
      if (entry !== platform && entry !== `midi-${platform}`) {
        await rm(join(prebuilds, entry), { recursive: true, force: true });
      }
    }
  }
  const midiModules = dirname(dirname(midiRoot));
  for (const name of ["pkg-prebuilds", "tslib", "node-addon-api"]) {
    await copyFrom(join(midiModules, name), name);
  }
}
await copyWorkspacePackage("cloud-protocol", join(repoRoot, "packages", "cloud-protocol"));
await copyWorkspacePackage("agent-protocol", join(repoRoot, "packages", "agent-protocol"));
await copyWorkspacePackage("artifact", join(repoRoot, "packages", "artifact"));

/**
 * Copy an npm dependency and its transitive dependencies into the stage.
 * The first copy of a name owns the top-level slot; a second version of the
 * same name is nested under its dependent package so Node's resolver keeps
 * both. This keeps the installer's Arborist/pacote tree intact without a
 * package manager in the packaged app.
 */
const copyDependencyClosure = async (names) => {
  const owners = new Map();
  const queue = names.map((name) => ({
    name,
    request: requireFromAgent,
    parent: outDir,
  }));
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

await copyDependencyClosure([
  "@npmcli/arborist",
  "@npmcli/config",
  "npm-package-arg",
  "pacote",
]);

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
  `[build-service] ${outDir} (main ${mainBytes} bytes, plan-worker ${workerBytes} bytes, version ${version})`,
);
