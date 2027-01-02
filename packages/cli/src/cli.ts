import { MessageChannel } from "node:worker_threads";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { ChildProcess } from "effect/process";
import {
  Cause,
  Console,
  Effect,
  FileSystem,
  Formatter,
  Logger,
  Option,
  Path,
  References,
  Runtime,
  Schema,
  Terminal,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  checkScript,
  describeConfigMigration,
  filterPackages,
  migrateConfig,
  planScript,
  preflightScript,
  runScript,
  type CredentialAuthorizationInfo,
  type PackageInfo,
  type PreflightReport,
  type PackageResourceField,
} from "@ballast/core";
import { makeCredentialOAuthHost } from "./oauth/index.ts";
import { guideForVersion, loadMigrationCatalog } from "./migrations.ts";
import { cliVersion } from "./version.ts";
import { checkProjectDependencies } from "./dependencies.ts";
import { discoverPackages } from "./packages.ts";
import {
  ensureProjectSetup,
  warnProjectVersionForScript,
} from "./project-setup.ts";
import { upgrade } from "./upgrade.ts";
import { runTui } from "./tui.ts";
import {
  bundleArtifacts,
  makeFileStoreHost,
  startArtifactGateway,
  type ArtifactGateway,
} from "./artifacts/index.ts";

class ReportedFailure extends Error {
  override readonly [Runtime.errorReported] = false;
}

const colorEnabled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const interactiveTerminal = () =>
  process.stdin.isTTY === true &&
  process.stdout.isTTY === true &&
  process.env.TERM !== "dumb";

type ConfirmCredentialAuthorization = (
  info: CredentialAuthorizationInfo,
) => Effect.Effect<void, unknown>;

/** Pause before launching the browser so the user sees which credential is being authorized. */
const makeCredentialAuthorizationPrompt: Effect.Effect<
  ConfirmCredentialAuthorization,
  unknown,
  Terminal.Terminal
> = Effect.gen(function* () {
  if (!interactiveTerminal()) {
    return () => Effect.void;
  }
  const terminal = yield* Terminal.Terminal;
  return (_info: CredentialAuthorizationInfo): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      yield* terminal.display(
        "Press Enter to open the authorization page in your browser (Ctrl+C cancels): ",
      );
      yield* terminal.readLine.pipe(
        Effect.mapError(() => new Error("Credential authorization cancelled")),
      );
    });
});
const color = (code: number, text: string): string =>
  colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text;
const red = (text: string) => color(31, text);
const green = (text: string) => color(32, text);
const gray = (text: string) => color(90, text);
const bold = (text: string) => color(1, text);

/** Load `.env` next to the config file into process.env without overriding existing variables. */
const loadEnvForConfig = (
  configPath: string,
): Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const envPath = path.join(path.dirname(configPath), ".env");
    if (!(yield* fs.exists(envPath))) return;
    yield* Effect.try({
      try: () => process.loadEnvFile(envPath),
      catch: (error) =>
        new Error(
          `Could not load ${envPath}: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
  });

const reportConfigMigration = (
  configPath: string,
  migration: ReturnType<typeof migrateConfig>,
): Effect.Effect<void> =>
  Console.error(
    `Migrated ${configPath}: ${describeConfigMigration(migration)}`,
  );

const readConfig = (
  configPath: string,
): Effect.Effect<unknown, unknown, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(configPath);
    const parsed = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(text);
    const migration = migrateConfig(parsed);
    if (migration.changed) {
      yield* fs.writeFileString(
        configPath,
        JSON.stringify(migration.config, null, 2) + "\n",
      );
      yield* reportConfigMigration(configPath, migration);
    }
    return migration.config;
  });

const reportFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, ReportedFailure, R> =>
  effect.pipe(
    Effect.catch((error: E) =>
      Effect.gen(function* () {
        const message = error instanceof Error ? error.message : String(error);
        yield* Console.error(red(message));
        return yield* Effect.fail(new ReportedFailure());
      }),
    ),
  );

const requireProjectDependencies = (script: string): Effect.Effect<void, Error> =>
  Effect.try({
    try: () => checkProjectDependencies(script),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

const loadPackages = (script?: string) =>
  Effect.tryPromise({
    try: () => discoverPackages(script === undefined ? {} : { scriptPath: script }),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

const loadCredentialDefinitions = (script: string) =>
  loadPackages(script).pipe(Effect.map((discovered) => discovered.credentials));

const checkCommand = Command.make(
  "check",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
  },
  Effect.fn(function* ({ script }) {
    yield* Effect.sync(() => warnProjectVersionForScript(script));
    yield* reportFailure(requireProjectDependencies(script));
    const result = yield* checkScript(script);
    yield* Console.log("== tsgo typecheck ==");
    if (result.typecheck.output.length > 0) yield* Console.log(result.typecheck.output);
    yield* Console.log(`typecheck: ${result.typecheck.ok ? "passed" : "failed"}`);
    yield* Console.log("== oxlint lint ==");
    if (result.lint.output.length > 0) yield* Console.log(result.lint.output);
    yield* Console.log(`lint: ${result.lint.ok ? "passed" : "failed"}`);
    yield* Console.log(
      `check ${result.ok ? "passed" : "failed"} (${result.files.length} file(s))`,
    );
    if (!result.ok) {
      yield* Effect.fail(new ReportedFailure());
    }
  }),
);

const planCommand = Command.make(
  "plan",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
  },
  Effect.fn(function* ({ script }) {
    yield* Effect.sync(() => warnProjectVersionForScript(script));
    yield* reportFailure(requireProjectDependencies(script));
    const manifest = yield* reportFailure(
      Effect.gen(function* () {
        const credentials = yield* loadCredentialDefinitions(script);
        return yield* planScript(script, [], { credentials });
      }),
    );
    yield* Console.log(JSON.stringify(manifest));
  }),
);

const preflightCommand = Command.make(
  "preflight",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
    config: Argument.String("config").pipe(
      Argument.withDescription("Path to the config file"),
      Argument.optional,
    ),
  },
  Effect.fn(function* ({ script, config }) {
    yield* Effect.sync(() => warnProjectVersionForScript(script));
    yield* reportFailure(
      Effect.gen(function* () {
        yield* requireProjectDependencies(script);
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        yield* loadEnvForConfig(configPath);
        const parsed = yield* readConfig(configPath);
        const interactive = interactiveTerminal();
        const confirmCredentialAuthorization = interactive
          ? yield* makeCredentialAuthorizationPrompt
          : undefined;
        const credentials = yield* loadCredentialDefinitions(script);
        const oauthHost = makeCredentialOAuthHost();
        const report = yield* preflightScript(
          script,
          [],
          parsed,
          {
            mode: interactive ? "authorize" : "check",
            credentials,
            oauthHost,
            ...(confirmCredentialAuthorization === undefined
              ? {}
              : { confirmCredentialAuthorization }),
          },
        );
        yield* Console.log(bold("Credentials"));
        let failed = false;
        if (report.credentials.length === 0) {
          yield* Console.log(gray("(none)"));
        }
        for (const result of report.credentials) {
          const label = `${result.id} ${gray("(" + result.oauth + ")")}`;
          if (result.ok) {
            yield* Console.log(`${green("✓")} ${label}`);
          } else {
            failed = true;
            yield* Console.log(`${red("✗")} ${label}: ${red(result.error ?? "failed")}`);
          }
        }
        yield* Console.log("");
        yield* Console.log(bold("Resources"));
        for (const result of report.resources) {
          const label = `${result.id} ${gray("(" + result.kind + ")")}`;
          if (result.ok) {
            yield* Console.log(`${green("✓")} ${label}`);
          } else {
            failed = true;
            yield* Console.log(`${red("✗")} ${label}: ${red(result.error ?? "failed")}`);
          }
        }
        if (failed) {
          return yield* Effect.fail(new ReportedFailure());
        }
      }),
    );
    yield* Console.log(green("preflight passed"));
  }),
);

const schemaCommand = Command.make(
  "schema",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
    config: Argument.String("config").pipe(
      Argument.withDescription("Path to the config file"),
      Argument.optional,
    ),
  },
  Effect.fn(function* ({ script, config }) {
    yield* Effect.sync(() => warnProjectVersionForScript(script));
    yield* reportFailure(
      Effect.gen(function* () {
        yield* requireProjectDependencies(script);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        const credentials = yield* loadCredentialDefinitions(script);
        const manifest = yield* planScript(script, [], { credentials });
        const schemaPath = path.join(
          path.dirname(configPath),
          path.basename(configPath, path.extname(configPath)) + ".schema.json",
        );
        yield* fs.writeFileString(
          schemaPath,
          JSON.stringify(manifest.configSchema, null, 2) + "\n",
        );
        let current: Record<string, unknown> = {};
        if (yield* fs.exists(configPath)) {
          const text = yield* fs.readFileString(configPath);
          const parsed = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Unknown),
          )(text);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return yield* Effect.fail(
              new Error("Config file must contain a JSON object"),
            );
          }
          const migration = migrateConfig(parsed);
          if (migration.changed) {
            yield* reportConfigMigration(configPath, migration);
          }
          current = migration.config as Record<string, unknown>;
        }
        const relative = path.relative(path.dirname(configPath), schemaPath);
        const schemaRef = relative.startsWith(".") ? relative : "./" + relative;
        const next = Object.fromEntries([
          ["$schema", schemaRef],
          ...Object.entries(current).filter(([key]) => key !== "$schema"),
        ]);
        yield* fs.writeFileString(configPath, JSON.stringify(next, null, 2) + "\n");
        yield* Console.log(`schema: ${schemaPath}`);
        yield* Console.log(`config: ${configPath}`);
      }),
    );
  }),
);

const preflightFailureMessage = (report: PreflightReport): string | undefined => {
  const lines: string[] = [];
  for (const result of report.credentials) {
    if (!result.ok) {
      lines.push(
        `credential "${result.id}" (${result.oauth}): ${result.error ?? "failed"}`,
      );
    }
  }
  for (const result of report.resources) {
    if (!result.ok) {
      lines.push(
        `resource "${result.id}" (${result.kind}): ${result.error ?? "failed"}`,
      );
    }
  }
  if (lines.length === 0) return undefined;
  return "Preflight failed:\n" + lines.map((line) => "  - " + line).join("\n");
};

const runCommand = Command.make(
  "run",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
    config: Argument.String("config").pipe(
      Argument.withDescription("Path to the config file"),
      Argument.optional,
    ),
  },
  Effect.fn(function* ({ script, config }) {
    yield* Effect.sync(() => warnProjectVersionForScript(script));
    const interactive = interactiveTerminal();
    yield* reportFailure(
      Effect.gen(function* () {
        yield* requireProjectDependencies(script);
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        yield* loadEnvForConfig(configPath);
        const parsed = yield* readConfig(configPath);
        const resources = [] as const;
        let gateway: ArtifactGateway | undefined;
        let channel: MessageChannel | undefined;
        const run = Effect.gen(function* () {
          const credentials = yield* loadCredentialDefinitions(script);
          const preflight = yield* preflightScript(script, resources, parsed, {
            mode: "check",
            credentials,
            oauthHost: makeCredentialOAuthHost(),
          });
          const preflightFailure = preflightFailureMessage(preflight);
          if (preflightFailure !== undefined) {
            return yield* Effect.fail(new Error(preflightFailure));
          }
          const manifest = yield* planScript(script, resources, { credentials });
          const artifacts = manifest.artifacts ?? [];
          if (artifacts.length > 0) {
            const scriptPath = path.resolve(script);
            const projectRoot = path.dirname(scriptPath);
            yield* Effect.tryPromise({
              try: () => bundleArtifacts(projectRoot, artifacts, projectRoot),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
            const apiChannel = new MessageChannel();
            channel = apiChannel;
            gateway = yield* Effect.tryPromise({
              try: () =>
                startArtifactGateway({
                  projectRoot,
                  projectName: path.basename(projectRoot),
                  entry: path.relative(projectRoot, scriptPath).split("\\").join("/"),
                  manifest,
                  apiPort: apiChannel.port1,
                }),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
          }
          const artifactOptions =
            gateway === undefined || channel === undefined
              ? { storeHost: makeFileStoreHost(path.dirname(path.resolve(script))) }
              : {
                  artifactHost: gateway.host,
                  artifactPort: channel.port2,
                  storeHost: makeFileStoreHost(path.dirname(path.resolve(script))),
                };
          if (interactive) {
            const tuiGateway = gateway;
            yield* runTui(script, resources, parsed, {
              credentials,
              oauthHost: makeCredentialOAuthHost(),
              ...artifactOptions,
              ...(tuiGateway === undefined
                ? {}
                : {
                    onLog: (line: Parameters<ArtifactGateway["recordLog"]>[0]) =>
                      tuiGateway.recordLog(line),
                    bindArtifactRequests: (listener) =>
                      tuiGateway.setRequestListener(listener),
                  }),
            });
          } else {
            const confirmCredentialAuthorization = yield* makeCredentialAuthorizationPrompt;
            const run = runScript(script, resources, parsed, {
              credentials,
              oauthHost: makeCredentialOAuthHost(),
              confirmCredentialAuthorization,
              ...artifactOptions,
            });
            if (gateway === undefined) {
              yield* run;
            } else {
              const sink = gateway;
              const logger = Logger.make<unknown, void>((options) => {
                const annotations = options.fiber.getRef(References.CurrentLogAnnotations) as Record<
                  string,
                  unknown
                >;
                const resource = annotations[ballastResourceAnnotation];
                const subscription = annotations[ballastSubscriptionAnnotation];
                const level = String(options.logLevel).toUpperCase();
                const messages = Array.isArray(options.message)
                  ? options.message
                  : [options.message];
                const parts = messages.map((message) =>
                  typeof message === "string"
                    ? message
                    : Formatter.format(message, { space: 2 }),
                );
                let text = parts.join(" ");
                if (options.cause.reasons.length > 0) {
                  const cause = Cause.pretty(options.cause);
                  text = text.length > 0 ? text + "\n" + cause : cause;
                }
                const mapped =
                  level === "DEBUG"
                    ? "debug"
                    : level === "WARN" || level === "WARNING"
                      ? "warning"
                      : level === "ERROR" || level === "FATAL"
                        ? "error"
                        : "info";
                sink.recordLog({
                  level: mapped,
                  message: text,
                  ...(typeof resource === "string"
                    ? { unitName: resource }
                    : typeof subscription === "string"
                      ? { unitName: subscription }
                      : {}),
                });
                Logger.defaultLogger.log(options);
              });
              yield* Effect.provide(run, Logger.layer([logger]));
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              await gateway?.close().catch(() => {});
              channel?.port2.close();
            }),
          ),
        );
        yield* run;
      }),
    );
    if (!interactive) {
      yield* Console.log(green("done"));
    }
  }),
);

const formatFields = (
  fields: ReadonlyArray<PackageResourceField>,
  indent: string,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  for (const field of fields) {
    const label = field.required ? field.name : field.name + "?";
    if (field.variants !== undefined && field.variants.length > 0) {
      lines.push(`${indent}${label}: one of`);
      for (const variant of field.variants) {
        lines.push(`${indent}  ${variant.name}:`);
        lines.push(...formatFields(variant.fields, indent + "    "));
      }
      continue;
    }
    if (field.fields !== undefined && field.fields.length > 0) {
      lines.push(`${indent}${label}:`);
      lines.push(...formatFields(field.fields, indent + "  "));
      continue;
    }
    lines.push(`${indent}${label}: ${field.type}`);
  }
  return lines;
};

const formatPackage = (pkg: PackageInfo): ReadonlyArray<string> => {
  const lines = [`${bold(pkg.name)} ${gray("— " + pkg.description)}`];
  if (pkg.exports.length > 0) lines.push(`  exports: ${pkg.exports.join(", ")}`);
  if (pkg.credentials.length > 0) {
    lines.push(`  credentials (${pkg.credentials.length})`);
    for (const credential of pkg.credentials) {
      lines.push(`    ${credential.domain}`);
      if (credential.fields.length === 0) {
        lines.push("      config: (none)");
      } else {
        lines.push("      config:");
        lines.push(...formatFields(credential.fields, "        "));
      }
    }
  }
  lines.push(`  resources (${pkg.resources.length})`);
  for (const resource of pkg.resources) {
    lines.push(`    ${resource.kind}`);
    if (resource.fields.length === 0) {
      lines.push(`      config: (none)`);
    } else {
      lines.push(`      config:`);
      lines.push(...formatFields(resource.fields, "        "));
    }
  }
  lines.push(`  subscriptions (${pkg.subscriptions.length})`);
  for (const subscription of pkg.subscriptions) {
    const label =
      subscription.name === subscription.type
        ? subscription.name
        : `${subscription.name} (${subscription.type})`;
    const scopes =
      subscription.scopes.length > 0 ? `  scopes: ${subscription.scopes.join(", ")}` : "";
    lines.push(`    ${label}${gray(scopes)}`);
  }
  lines.push(`  requests (${pkg.requests.length})`);
  for (const request of pkg.requests) {
    const target =
      request.method !== undefined && request.path !== undefined
        ? `  ${request.method} ${request.path}`
        : "";
    const scopes = request.scopes.length > 0 ? `  scopes: ${request.scopes.join(", ")}` : "";
    lines.push(`    ${request.name}${gray(target + scopes)}`);
  }
  return lines;
};

const inspectCommand = Command.make(
  "inspect",
  {
    package: Argument.String("package").pipe(
      Argument.withDescription("Package name or short name (for example obs or @ballast/obs)"),
      Argument.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print structured JSON"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ package: query, json }) {
    yield* reportFailure(
      Effect.gen(function* () {
        const discovered = yield* loadPackages();
        const matched = filterPackages(
          discovered.packages.map((pkg) => pkg.info),
          Option.getOrUndefined(query),
        );
        if (matched.length === 0) {
          return yield* Effect.fail(
            new Error(`Unknown package "${Option.getOrUndefined(query) ?? ""}"`),
          );
        }
        if (json) {
          yield* Console.log(JSON.stringify({ packages: matched }));
          return;
        }
        for (const pkg of matched) {
          for (const line of formatPackage(pkg)) yield* Console.log(line);
        }
      }),
    );
  }),
);

const upgradeCommand = Command.make(
  "upgrade",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Check the release manifest and report whether an update is available without installing",
      ),
      Flag.withDefault(false),
    ),
    version: Flag.String("version").pipe(
      Flag.withDescription(
        "Install a specific release version (for example 0.4.0 or v0.4.0); also allows rollback",
      ),
      Flag.optional,
    ),
    channel: Flag.String("channel").pipe(
      Flag.withDescription("Release channel to upgrade from: stable (default) or dev"),
      Flag.optional,
    ),
  },
  Effect.fn(function* ({ check, version, channel }) {
    yield* reportFailure(
      Effect.gen(function* () {
        const lines = yield* Effect.tryPromise({
          try: () =>
            upgrade({
              check,
              version: Option.getOrUndefined(version),
              channel: Option.getOrUndefined(channel),
            }),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        for (const line of lines) yield* Console.log(line);
      }),
    );
  }),
).pipe(Command.withDescription("Upgrade the Ballast CLI from a GitHub release"));

const migrateCommand = Command.make(
  "migrate",
  {
    list: Flag.Boolean("list").pipe(
      Flag.withDescription("List migration guides included with this CLI"),
      Flag.withDefault(false),
    ),
    version: Flag.String("version").pipe(
      Flag.withDescription("Print the migration guide for a specific version (for example 0.3.0)"),
      Flag.optional,
    ),
  },
  Effect.fn(function* ({ list, version }) {
    yield* reportFailure(
      Effect.gen(function* () {
        const catalog = yield* Effect.try({
          try: () => loadMigrationCatalog(),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        if (list) {
          if (catalog.guides.length === 0) {
            yield* Console.log("No migration guides are available in this Ballast build.");
            return;
          }
          for (const guide of catalog.guides) {
            yield* Console.log(guide);
          }
          return;
        }
        const requested = Option.getOrUndefined(version) ?? cliVersion;
        const guide = yield* Effect.try({
          try: () => guideForVersion(catalog, requested),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        if (guide !== undefined) {
          yield* Console.log(guide.content.replace(/\r?\n$/, ""));
          return;
        }
        yield* Console.log(`No migration guide for Ballast ${requested}.`);
        if (catalog.guides.length === 0) {
          yield* Console.log("No migration guides are available in this Ballast build.");
          return;
        }
        yield* Console.log(`Available guides: ${catalog.guides.join(", ")}`);
        yield* Console.log(
          "Run `ballast migrate --version <version>` to print a guide for a specific version, or `ballast migrate --list` to list guides.",
        );
      }),
    );
  }),
).pipe(Command.withDescription("Print the migration guide for this Ballast version"));

const findProjectDirectory = (
  explicit: string | undefined,
): Effect.Effect<string, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const start = explicit === undefined ? path.resolve() : path.resolve(explicit);
    let current = start;
    while (true) {
      if (yield* fs.exists(path.join(current, "package.json"))) {
        return current;
      }
      if (explicit !== undefined) {
        return yield* Effect.fail(new Error(`No package.json found in ${start}`));
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return yield* Effect.fail(new Error(`No package.json found in ${start} or any parent directory`));
      }
      current = parent;
    }
  });

const resolvePnpm = (
  path: Path.Path,
): Effect.Effect<
  { readonly command: string; readonly args: readonly string[] },
  Error,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const windows = path.sep === "\\";
    const override = process.env.BALLAST_PNPM;
    if (override !== undefined && override.length > 0) {
      if (!(yield* fs.exists(override))) {
        return yield* Effect.fail(new Error(`BALLAST_PNPM points to a missing file: ${override}`));
      }
      return { command: override, args: ["install"] };
    }
    const toolsDir = process.env.BALLAST_TOOLS_DIR;
    if (toolsDir !== undefined && toolsDir.length > 0) {
      const bundled = path.join(toolsDir, "pnpm", windows ? "pnpm.exe" : "pnpm");
      if (yield* fs.exists(bundled)) {
        return { command: bundled, args: ["install"] };
      }
    }
    return windows
      ? { command: "cmd.exe", args: ["/c", "pnpm", "install"] }
      : { command: "pnpm", args: ["install"] };
  });

const installCommand = Command.make(
  "install",
  {
    directory: Argument.String("directory").pipe(
      Argument.withDescription(
        "Project directory (defaults to the nearest package.json above the current directory)",
      ),
      Argument.optional,
    ),
  },
  Effect.fn(function* ({ directory }) {
    yield* reportFailure(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const projectRoot = yield* findProjectDirectory(Option.getOrUndefined(directory));
        const pnpm = yield* resolvePnpm(path);
        const exitCode = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* ChildProcess.make(pnpm.command, pnpm.args, {
              cwd: projectRoot,
              stdin: "inherit",
              stdout: "inherit",
              stderr: "inherit",
            });
            return yield* handle.exitCode;
          }),
        ).pipe(
          Effect.mapError((error) => new Error(`Could not run pnpm: ${error.message}`)),
        );
        if (Number(exitCode) !== 0) {
          return yield* Effect.fail(new Error(`pnpm install exited with code ${exitCode}`));
        }
        yield* Effect.sync(() => ensureProjectSetup(projectRoot));
        yield* Console.log(`installed dependencies in ${projectRoot}`);
      }),
    );
  }),
);

const cli = Command.make("ballast").pipe(
  Command.withDescription("Run and check Ballast scripts"),
  Command.withSubcommands([
    checkCommand,
    installCommand,
    inspectCommand,
    migrateCommand,
    planCommand,
    preflightCommand,
    runCommand,
    schemaCommand,
    upgradeCommand,
  ]),
);

cli.pipe(
  Command.run({ version: cliVersion }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
