import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { agentError, type AgentError } from "@ballast/agent-protocol";
import type {
  ProjectDependencies as ProjectDependenciesView,
  ProjectDependency,
  ProjectDependencyStatus,
} from "@ballast/agent-protocol";
import type { ProjectRecord } from "./projects.ts";

const DEPENDENCY_DIRECTORY = "deps";
const PROJECT_MODULES = "node_modules";
const SERVICE_OWNED = ["effect", "@ballast/", "solid-js", "@solidjs/web"];

interface PackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly type?: string;
  readonly ballast?: unknown;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

interface NpmConfigModule {
  readonly default: new (options: Readonly<Record<string, unknown>>) => {
    load(): Promise<void>;
    readonly flat: Readonly<Record<string, unknown>>;
  };
}

interface NpmDefinitionsModule {
  readonly default: {
    readonly definitions: unknown;
    readonly flatten: unknown;
    readonly nerfDarts: unknown;
    readonly shorthands: unknown;
  };
}

interface ArboristModule {
  readonly Arborist: new (options: Readonly<Record<string, unknown>>) => {
    reify(options: Readonly<Record<string, unknown>>): Promise<unknown>;
  };
}

interface PacoteModule {
  readonly manifest: (
    spec: string,
    options: Readonly<Record<string, unknown>>,
  ) => Promise<{ readonly version?: string }>;
}

interface NpaModule {
  readonly default: (spec: string) => {
    readonly name?: string;
    readonly rawSpec: string;
    readonly type: string;
  };
}

export interface ProjectDependencyService {
  readonly status: (project: ProjectRecord) => Effect.Effect<ProjectDependenciesView, AgentError>;
  readonly install: (project: ProjectRecord) => Effect.Effect<ProjectDependenciesView, AgentError>;
  readonly add: (
    project: ProjectRecord,
    packageSpec: string,
    spec?: string,
  ) => Effect.Effect<ProjectDependenciesView, AgentError>;
  readonly remove: (project: ProjectRecord, name: string) => Effect.Effect<ProjectDependenciesView, AgentError>;
}

export class ProjectDependencies extends Context.Service<
  ProjectDependencies,
  ProjectDependencyService
>()("ballast/service/ProjectDependencies") {}

const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isServiceOwned = (name: string): boolean =>
  SERVICE_OWNED.some((owned) => (owned.endsWith("/") ? name.startsWith(owned) : name === owned));

const dependencyFile = (path: Path.Path, project: ProjectRecord): string =>
  path.join(project.root, "package.json");

const lockFile = (path: Path.Path, project: ProjectRecord): string =>
  path.join(project.root, "package-lock.json");

const modulesPath = (path: Path.Path, project: ProjectRecord): string =>
  path.join(project.root, PROJECT_MODULES);

const readPackageJson = async (file: string): Promise<PackageJson | undefined> => {
  try {
    const text = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as PackageJson) : undefined;
  } catch {
    return undefined;
  }
};

const readJson = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
};

const lstatSafe = async (file: string) => {
  try {
    return await lstat(file);
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    throw cause;
  }
};

const statSafe = async (file: string) => {
  try {
    return await stat(file);
  } catch {
    return undefined;
  }
};

const writeJson = async (file: string, value: unknown): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  const temporary = file + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(temporary, file);
};

const installedVersion = async (root: string, name: string): Promise<string | undefined> => {
  const pkg = await readPackageJson(
    join(root, PROJECT_MODULES, ...name.split("/"), "package.json"),
  );
  return typeof pkg?.version === "string" ? pkg.version : undefined;
};

const dependencyList = async (
  root: string,
  pkg: PackageJson,
): Promise<ReadonlyArray<ProjectDependency>> => {
  const entries = Object.entries(pkg.dependencies ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const dependencies: Array<ProjectDependency> = [];
  for (const [name, spec] of entries) {
    const owned = isServiceOwned(name);
    const version = owned ? undefined : await installedVersion(root, name);
    dependencies.push({
      name,
      spec,
      ...(version === undefined ? {} : { version }),
      installed: owned || version !== undefined,
      serviceOwned: owned,
    });
  }
  return dependencies;
};

const installable = (pkg: PackageJson): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(pkg.dependencies ?? {}).filter(([name]) => !isServiceOwned(name)),
  );

const unsupportedDependency = (
  pkg: PackageJson,
): readonly [string, string] | undefined =>
  Object.entries(installable(pkg)).find(([, spec]) =>
    /^(?:file|link|workspace):/.test(spec),
  );

const loadNpmConfig = async (directory: string): Promise<Readonly<Record<string, unknown>>> => {
  try {
    const [{ default: Config }, { default: definitions }] = await Promise.all([
      import("@npmcli/config") as Promise<unknown> as Promise<NpmConfigModule>,
      import("@npmcli/config/lib/definitions/index.js") as Promise<unknown> as Promise<NpmDefinitionsModule>,
    ]);
    const config = new Config({
      npmPath: directory,
      cwd: directory,
      env: { ...process.env },
      argv: [process.execPath, process.execPath, "--prefix", directory],
      execPath: process.execPath,
      platform: process.platform,
      definitions: definitions.definitions,
      flatten: definitions.flatten,
      nerfDarts: definitions.nerfDarts,
      shorthands: definitions.shorthands,
      warn: false,
    });
    await config.load();
    return config.flat;
  } catch {
    return {};
  }
};

const packageName = (pkg: PackageJson, fallback: string): string =>
  typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : fallback;

const cleanupGenerations = async (root: string, current: string): Promise<void> => {
  const entries = await readdir(root).catch(() => [] as string[]);
  const generations = entries
    .filter((entry) => /^\d+$/.test(entry))
    .sort((left, right) => Number(left) - Number(right));
  const keep = new Set([current, ...generations.slice(-2)]);
  for (const entry of entries) {
    if (entry === current || keep.has(entry)) continue;
    if (/^\d+$/.test(entry) || entry.startsWith(".staging-")) {
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
    }
  }
};

export const ProjectDependenciesLive = Layer.effect(
  ProjectDependencies,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const semaphore = yield* Semaphore.make(1);
    const installing = yield* Ref.make<ReadonlySet<string>>(new Set());
    const failures = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const status = (project: ProjectRecord): Effect.Effect<ProjectDependenciesView, AgentError> =>
      Effect.gen(function* () {
        const pkg = yield* Effect.promise(() => readPackageJson(dependencyFile(path, project)));
        const inFlight = (yield* Ref.get(installing)).has(project.id);
        const failure = (yield* Ref.get(failures)).get(project.id);
        if (pkg === undefined) {
          return {
            projectId: project.id,
            status: "missing",
            dependencies: [],
            ...(failure === undefined ? {} : { error: failure }),
          } satisfies ProjectDependenciesView;
        }
        const dependencies = yield* Effect.promise(() => dependencyList(project.root, pkg));
        const thirdParty = dependencies.filter((entry) => !entry.serviceOwned);
        const lock = yield* Effect.promise(() => statSafe(lockFile(path, project)));
        const manifest = yield* Effect.promise(() => statSafe(dependencyFile(path, project)));
        const modules = yield* Effect.promise(() => lstatSafe(modulesPath(path, project)));
        const allInstalled = thirdParty.every((entry) => entry.installed);
        const stale =
          thirdParty.length > 0 &&
          lock !== undefined &&
          manifest !== undefined &&
          manifest.mtimeMs > lock.mtimeMs;
        const state: ProjectDependencyStatus =
          inFlight
            ? "installing"
            : thirdParty.length === 0
              ? "ready"
              : !allInstalled || modules === undefined
                ? "missing"
                : stale
                  ? "stale"
                  : "ready";
        return {
          projectId: project.id,
          status: state,
          dependencies,
          ...(lock === undefined ? {} : { installedAt: lock.mtimeMs }),
          ...(failure === undefined ? {} : { error: failure }),
        } satisfies ProjectDependenciesView;
      });

    const installNow = (project: ProjectRecord): Effect.Effect<ProjectDependenciesView, AgentError> =>
      Effect.gen(function* () {
        const file = dependencyFile(path, project);
        const pkg = yield* Effect.promise(() => readPackageJson(file));
        if (pkg === undefined) {
          return yield* Effect.fail(
            agentError("invalid", "The project has no readable package.json: " + file),
          );
        }
        const unsupported = unsupportedDependency(pkg);
        if (unsupported !== undefined) {
          return yield* Effect.fail(
            agentError(
              "invalid",
              "Local package specifiers are not portable and are not installed: " +
                unsupported[0] +
                "=" +
                unsupported[1],
            ),
          );
        }
        const dependencies = installable(pkg);
        const rootModules = modulesPath(path, project);
        const existingModules = yield* Effect.promise(() => lstatSafe(rootModules));
        if (existingModules !== undefined && !existingModules.isSymbolicLink()) {
          return yield* Effect.fail(
            agentError(
              "conflict",
              "The project has a user-managed node_modules directory; remove it before Ballast installs dependencies",
            ),
          );
        }
        if (Object.keys(dependencies).length === 0) {
          if (existingModules !== undefined) {
            yield* Effect.promise(() => rm(rootModules, { recursive: true, force: true }));
          }
          yield* Ref.update(failures, (map) => {
            const next = new Map(map);
            next.delete(project.id);
            return next;
          });
          return yield* status(project);
        }

        const root = path.join(project.root, ".ballast", DEPENDENCY_DIRECTORY);
        yield* Effect.promise(() => mkdir(root, { recursive: true }));
        const staging = path.join(root, ".staging-" + Date.now() + "-" + randomBytes(4).toString("hex"));
        yield* Effect.promise(() => mkdir(staging, { recursive: true }));
        const installed = yield* Effect.tryPromise({
          try: async () => {
            // Arborist keys lockfile entries relative to the real path. A
            // symlinked temp root (/var -> /private/var on macOS) would write
            // ../../ keys that never resolve in the project.
            const stagingReal = await realpath(staging);
            await writeJson(path.join(stagingReal, "package.json"), {
              name: packageName(pkg, project.name),
              version: typeof pkg.version === "string" ? pkg.version : "0.0.0",
              private: true,
              type: "module",
              dependencies,
            } satisfies PackageJson);
            const existingLock = await readJson(lockFile(path, project));
            if (existingLock !== undefined) {
              await writeJson(path.join(stagingReal, "package-lock.json"), existingLock);
            }
            const options = {
              ...(await loadNpmConfig(project.root)),
              path: stagingReal,
              audit: false,
              windowsHide: true,
              binLinks: true,
              progress: false,
              savePrefix: "",
              ignoreScripts: true,
            };
            const { Arborist } = await (import("@npmcli/arborist") as Promise<unknown> as Promise<ArboristModule>);
            const arborist = new Arborist(options);
            await arborist.reify({
              add: [],
              update: false,
              save: true,
              saveType: "prod",
            });
            const nextLock = await readJson(path.join(stagingReal, "package-lock.json"));
            if (nextLock !== undefined) {
              await writeJson(lockFile(path, project), nextLock);
            }
            return true;
          },
          catch: (cause) =>
            agentError("internal", "Could not install project dependencies: " + errorText(cause)),
        }).pipe(
          Effect.tapError(() =>
            Effect.promise(() => rm(staging, { recursive: true, force: true }).catch(() => undefined)),
          ),
        );

        if (!installed) {
          return yield* Effect.fail(
            agentError("internal", "Could not install project dependencies"),
          );
        }

        const generation = String(Date.now());
        const destination = path.join(root, generation);
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(destination, { recursive: true });
            await rename(path.join(staging, "node_modules"), path.join(destination, "node_modules"));
            const current = await lstatSafe(rootModules);
            if (current !== undefined) await rm(rootModules, { recursive: true, force: true });
            const target =
              process.platform === "win32"
                ? path.join(destination, "node_modules")
                : path.join(".ballast", DEPENDENCY_DIRECTORY, generation, "node_modules");
            await symlink(target, rootModules, process.platform === "win32" ? "junction" : "dir");
            await rm(staging, { recursive: true, force: true });
            await cleanupGenerations(root, generation);
          },
          catch: (cause) =>
            agentError("internal", "Could not activate installed dependencies: " + errorText(cause)),
        });
        yield* Ref.update(failures, (map) => {
          const next = new Map(map);
          next.delete(project.id);
          return next;
        });
        return yield* status(project);
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Ref.update(failures, (map) => new Map(map).set(project.id, error.message));
            return yield* Effect.fail(error);
          }),
        ),
      );

    const clearInstalling = (projectId: string) =>
      Ref.update(installing, (set) => {
        const next = new Set(set);
        next.delete(projectId);
        return next;
      });

    const install = (project: ProjectRecord): Effect.Effect<ProjectDependenciesView, AgentError> =>
      semaphore.withPermit(
        Effect.acquireUseRelease(
          Ref.update(installing, (set) => new Set([...set, project.id])),
          () =>
            Effect.flatMap(installNow(project), () =>
              Effect.flatMap(clearInstalling(project.id), () => status(project)),
            ),
          () => clearInstalling(project.id),
        ),
      );

    const modify = (
      project: ProjectRecord,
      change: (dependencies: Readonly<Record<string, string>>) => Readonly<Record<string, string>>,
    ): Effect.Effect<ProjectDependenciesView, AgentError> =>
      Effect.gen(function* () {
        const file = dependencyFile(path, project);
        const original = yield* Effect.promise(() => readFile(file, "utf8").catch(() => undefined));
        const pkg = yield* Effect.promise(() => readPackageJson(file));
        if (pkg === undefined || original === undefined) {
          return yield* Effect.fail(
            agentError("invalid", "The project has no readable package.json: " + file),
          );
        }
        const next: PackageJson = {
          ...pkg,
          dependencies: change(pkg.dependencies ?? {}),
        };
        yield* Effect.tryPromise({
          try: () => writeJson(file, next),
          catch: (cause) =>
            agentError("internal", "Could not update package.json: " + errorText(cause)),
        });
        return yield* install(project).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => writeFile(file, original, "utf8").catch(() => undefined));
              return yield* Effect.fail(error);
            }),
          ),
        );
      });

    const add = (
      project: ProjectRecord,
      packageSpec: string,
      spec?: string,
    ): Effect.Effect<ProjectDependenciesView, AgentError> =>
      Effect.gen(function* () {
        const { default: npa } = yield* Effect.promise(
          () => import("npm-package-arg") as Promise<unknown> as Promise<NpaModule>,
        );
        const specText = spec === undefined ? packageSpec : packageSpec + "@" + spec;
        const parsed = yield* Effect.try({
          try: () => npa(specText),
          catch: (cause) =>
            agentError("invalid", "Invalid package spec: " + errorText(cause)),
        });
        const name = parsed.name;
        if (name === undefined) {
          return yield* Effect.fail(
            agentError("invalid", "The package spec has no package name: " + specText),
          );
        }
        if (isServiceOwned(name)) {
          return yield* Effect.fail(
            agentError("invalid", name + " is provided by Ballast and is not installed from npm"),
          );
        }
        const requested =
          spec !== undefined
            ? spec
            : parsed.rawSpec === "" || parsed.rawSpec === "latest"
              ? yield* Effect.tryPromise({
                  try: async () => {
                    const { manifest } = await (import("pacote") as Promise<unknown> as Promise<PacoteModule>);
                    const value = await manifest(specText, await loadNpmConfig(project.root));
                    return typeof value.version === "string" ? "^" + value.version : parsed.rawSpec;
                  },
                  catch: (cause) =>
                    agentError("not-found", "Could not resolve " + name + ": " + errorText(cause)),
                })
              : parsed.rawSpec;
        return yield* modify(project, (dependencies) => ({ ...dependencies, [name]: requested }));
      });

    const remove = (
      project: ProjectRecord,
      name: string,
    ): Effect.Effect<ProjectDependenciesView, AgentError> =>
      Effect.gen(function* () {
        if (isServiceOwned(name)) {
          return yield* Effect.fail(
            agentError("invalid", name + " is provided by Ballast and cannot be removed from package.json"),
          );
        }
        return yield* modify(project, (dependencies) => {
          const next = { ...dependencies };
          delete next[name];
          return next;
        });
      });

    return ProjectDependencies.of({ status, install, add, remove });
  }),
);
