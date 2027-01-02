import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const scriptLintConfig = "oxlint.scripts.json";

export interface CheckStepResult {
  readonly ok: boolean;
  readonly output: string;
}

export interface CheckResult {
  readonly ok: boolean;
  readonly entry: string;
  readonly files: readonly string[];
  readonly typecheck: CheckStepResult;
  readonly lint: CheckStepResult;
}

interface CommandResult {
  readonly ok: boolean;
  readonly output: string;
}

const runCommand = (
  command: string,
  args: readonly string[],
  cwd: string,
): Effect.Effect<CommandResult, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make(command, args, { cwd, stdin: "ignore" });
      const output = yield* Stream.decodeText(handle.all).pipe(Stream.mkString);
      const exitCode = yield* handle.exitCode;
      return { ok: Number(exitCode) === 0, output };
    }),
  ).pipe(
    Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })),
  );

const localBin = (path: Path.Path, cwd: string, name: string) =>
  path.resolve(cwd, "node_modules", ".bin", path.sep === "\\" ? `${name}.cmd` : name);

const localSourceFiles = (
  output: string,
  cwd: string,
  workspaceSourceDir: string,
): Effect.Effect<string[], unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const nodeModules = `${path.sep}node_modules${path.sep}`;
    const candidates = [
      ...new Set(
        output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => path.resolve(cwd, line)),
      ),
    ];
    const files: string[] = [];
    for (const file of candidates) {
      if (
        file.includes(nodeModules) ||
        file.endsWith(".d.ts") ||
        file.startsWith(workspaceSourceDir)
      ) {
        continue;
      }
      if (yield* fs.exists(file)) {
        files.push(file);
      }
    }
    return files;
  });

const writeCheckConfig = (
  entry: string,
  cwd: string,
  dir: string,
  paths?: Record<string, ReadonlyArray<string>>,
  artifacts?: boolean,
): Effect.Effect<string, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configPath = path.join(dir, artifacts === true ? "tsconfig.artifacts.json" : "tsconfig.json");
    const baseConfig = path.join(cwd, "tsconfig.json");
    const typeRoots = path.join(cwd, "node_modules", "@types");
    const sdkDir = process.env.BALLAST_SDK_DIR;
    const bundledTypes =
      sdkDir === undefined ? undefined : path.join(sdkDir, "node_modules", "@types");
    const hasBaseConfig = yield* fs.exists(baseConfig);
    const hasTypeRoots = yield* fs.exists(typeRoots);
    const hasBundledTypes =
      bundledTypes !== undefined && (yield* fs.exists(path.join(bundledTypes, "node")));
    const roots = [
      ...(hasTypeRoots ? [typeRoots] : []),
      ...(hasBundledTypes ? [bundledTypes] : []),
    ];
    const defaults = hasBaseConfig
      ? {}
      : {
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
          allowImportingTsExtensions: true,
        };
    const compilerOptions: Record<string, unknown> = {
      ...defaults,
      noEmit: true,
      ...(artifacts === true
        ? {
            lib: ["ES2024", "DOM", "DOM.Iterable"],
            jsx: "preserve",
            jsxImportSource: "@solidjs/web",
          }
        : {}),
      ...(roots.length > 0 ? { typeRoots: roots, types: ["node"] } : {}),
      ...(paths === undefined ? {} : { paths }),
    };
    const config: Record<string, unknown> = {
      ...(hasBaseConfig ? { extends: baseConfig } : {}),
      compilerOptions,
      files: artifacts === true ? entry.split("\n").filter((item) => item.length > 0) : [entry],
      include: [],
    };
    yield* fs.writeFileString(configPath, JSON.stringify(config, null, 2));
    return configPath;
  });

const artifactSourceFiles = (
  directory: string,
): Effect.Effect<Array<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files: Array<string> = [];
    if (!(yield* fs.exists(directory))) return files;
    const walk = (current: string): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectoryEntries(current);
        for (const entry of entries) {
          if (
            entry.name === "node_modules" ||
            entry.name === "dist" ||
            entry.name.startsWith(".")
          ) {
            continue;
          }
          const full = path.join(current, entry.name);
          if (entry.type === "Directory") {
            yield* walk(full);
          } else if (
            (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
            !entry.name.endsWith(".d.ts")
          ) {
            files.push(full);
          }
        }
      });
    yield* walk(directory);
    files.sort();
    return files;
  });

/**
 * Typecheck and lint a user script and every local file it imports.
 * TypeScript (tsgo / Go) follows imports itself; Oxlint is given the local
 * program files reported by tsgo --listFilesOnly (excluding Ballast's own
 * library source and node_modules).
 */
export const checkScript = (
  scriptPath: string,
  cwd?: string,
): Effect.Effect<
  CheckResult,
  unknown,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const resolvedCwd = cwd === undefined ? path.resolve() : path.resolve(cwd);
      const entry = path.resolve(resolvedCwd, scriptPath);
      if (!(yield* fs.exists(entry))) {
        const typecheck = { ok: false, output: `Script not found: ${entry}` };
        return { ok: false, entry, files: [], typecheck, lint: { ok: false, output: "" } };
      }

      const moduleUrl = (import.meta as unknown as { readonly url: string }).url;
      const moduleDir = path.dirname(yield* path.fromFileUrl(new URL(moduleUrl)));
      const packageDir = path.resolve(moduleDir, "..");
      const bundledConfig = path.resolve(moduleDir, scriptLintConfig);
      const lintConfigPath = (yield* fs.exists(bundledConfig))
        ? bundledConfig
        : path.resolve(packageDir, scriptLintConfig);
      const workspaceSourceDir = `${path.resolve(moduleDir, "..", "..")}${path.sep}`;

      const toolsDir = process.env.BALLAST_TOOLS_DIR;
      const sdkDir = process.env.BALLAST_SDK_DIR;
      const sdkModules = sdkDir === undefined ? undefined : path.join(sdkDir, "node_modules");
      const paths: Record<string, ReadonlyArray<string>> = {};
      if (sdkModules !== undefined) {
        const candidates: ReadonlyArray<readonly [string, string]> = [
          ["@ballast/core", path.join(sdkModules, "@ballast", "core", "src", "index.ts")],
          ["@ballast/obs", path.join(sdkModules, "@ballast", "obs", "src", "index.ts")],
          ["@ballast/lifx", path.join(sdkModules, "@ballast", "lifx", "src", "index.ts")],
          [
            "@ballast/elgato-keylight",
            path.join(sdkModules, "@ballast", "elgato-keylight", "src", "index.ts"),
          ],
          ["@ballast/twitch", path.join(sdkModules, "@ballast", "twitch", "src", "index.ts")],
          [
            "@ballast/websocket",
            path.join(sdkModules, "@ballast", "websocket", "src", "index.ts"),
          ],
          ["@ballast/artifact", path.join(sdkModules, "@ballast", "artifact", "src", "index.ts")],
          [
            "@ballast/artifact/protocol",
            path.join(sdkModules, "@ballast", "artifact", "src", "protocol.ts"),
          ],
          ["@ballast/artifact/solid", path.join(sdkModules, "@ballast", "artifact", "src", "solid.ts")],
          ["effect", path.join(sdkModules, "effect", "dist", "index.d.ts")],
          ["@sceneify/core", path.join(sdkModules, "@sceneify", "core", "dist", "index.d.ts")],
          ["@sceneify/sources", path.join(sdkModules, "@sceneify", "sources", "dist", "index.d.ts")],
        ];
        for (const [specifier, file] of candidates) {
          if (yield* fs.exists(file)) paths[specifier] = [file];
        }
      }

      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "ballast-2-check-" });
      const configPath = yield* writeCheckConfig(
        entry,
        resolvedCwd,
        tempDir,
        Object.keys(paths).length > 0 ? paths : undefined,
      );

      const localTsgo = localBin(path, resolvedCwd, "tsgo");
      const localOxlint = localBin(path, resolvedCwd, "oxlint");
      const hasLocalTsgo = yield* fs.exists(localTsgo);
      const hasLocalOxlint = yield* fs.exists(localOxlint);
      const bundledTsgo =
        toolsDir === undefined
          ? undefined
          : path.join(toolsDir, "tsgo", "lib", path.sep === "\\" ? "tsgo.exe" : "tsgo");
      const bundledOxlint =
        toolsDir === undefined
          ? undefined
          : path.join(toolsDir, "node_modules", "oxlint", "dist", "cli.js");
      const tsgoCommand =
        !hasLocalTsgo && bundledTsgo !== undefined && (yield* fs.exists(bundledTsgo))
          ? bundledTsgo
          : localTsgo;
      const oxlintPrefix =
        !hasLocalOxlint && bundledOxlint !== undefined && (yield* fs.exists(bundledOxlint))
          ? [bundledOxlint]
          : [];
      const oxlintCommand =
        !hasLocalOxlint && oxlintPrefix.length > 0 ? process.execPath : localOxlint;

      const listed = yield* runCommand(
        tsgoCommand,
        ["--noEmit", "-p", configPath, "--listFilesOnly"],
        resolvedCwd,
      );
      const localFiles = yield* localSourceFiles(listed.output, resolvedCwd, workspaceSourceDir);
      const artifactFiles = yield* artifactSourceFiles(
        path.join(path.dirname(entry), "artifacts"),
      );
      const files = [
        ...(localFiles.length > 0 ? localFiles : [entry]),
        ...artifactFiles,
      ];

      const typecheckRun = yield* runCommand(
        tsgoCommand,
        ["--noEmit", "-p", configPath],
        resolvedCwd,
      );
      let artifactTypecheck: CommandResult | undefined;
      let artifactConfigPath: string | undefined;
      if (artifactFiles.length > 0) {
        artifactConfigPath = yield* writeCheckConfig(
          artifactFiles.join("\n"),
          resolvedCwd,
          tempDir,
          Object.keys(paths).length > 0 ? paths : undefined,
          true,
        );
        artifactTypecheck = yield* runCommand(
          tsgoCommand,
          ["--noEmit", "-p", artifactConfigPath],
          resolvedCwd,
        );
      }
      const typecheckOk = typecheckRun.ok && (artifactTypecheck?.ok ?? true);
      const typecheckOutput = [
        typecheckRun.output.trim(),
        artifactTypecheck?.output.trim() ?? "",
      ]
        .filter((text) => text.length > 0)
        .join("\n");
      const lintRun = yield* runCommand(
        oxlintCommand,
        [...oxlintPrefix, "--config", lintConfigPath, "--deny-warnings", ...files],
        resolvedCwd,
      );

      return {
        ok: typecheckOk && lintRun.ok,
        entry,
        files,
        typecheck: { ok: typecheckOk, output: typecheckOutput },
        lint: { ok: lintRun.ok, output: lintRun.output.trim() },
      };
    }),
  );
