import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Option, Path, Runtime, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  checkScript,
  corePackage,
  filterPackages,
  planScript,
  preflightScript,
  runScript,
  type PackageInfo,
  type PackageResourceField,
} from "@ballast/core";
import { obsPackage, obsResources } from "@ballast/obs";
import { twitchPackage, twitchResources } from "@ballast/twitch";
import { runTui } from "./tui.ts";

class ReportedFailure extends Error {
  override readonly [Runtime.errorReported] = false;
}

const colorEnabled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const interactiveTerminal = () =>
  process.stdin.isTTY === true &&
  process.stdout.isTTY === true &&
  process.env.TERM !== "dumb";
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

const checkCommand = Command.make(
  "check",
  {
    script: Argument.String("script").pipe(Argument.withDescription("Path to the script")),
  },
  Effect.fn(function* ({ script }) {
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
    const manifest = yield* reportFailure(
      planScript(script, [...obsResources, ...twitchResources]),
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
    yield* reportFailure(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        yield* loadEnvForConfig(configPath);
        const text = yield* fs.readFileString(configPath);
        const parsed = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(text);
        const results = yield* preflightScript(script, [...obsResources, ...twitchResources], parsed);
        yield* Console.log(bold("Resources"));
        let failed = false;
        for (const result of results) {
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
    yield* reportFailure(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        const manifest = yield* planScript(script, [...obsResources, ...twitchResources]);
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
              new Error("Config file must contain a JSON object keyed by resource id"),
            );
          }
          current = parsed as Record<string, unknown>;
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
    const interactive = interactiveTerminal();
    yield* reportFailure(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configPath = path.resolve(
          Option.getOrElse(config, () =>
            path.join(path.dirname(path.resolve(script)), "ballast.config.json"),
          ),
        );
        yield* loadEnvForConfig(configPath);
        const text = yield* fs.readFileString(configPath);
        const parsed = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(text);
        const resources = [...obsResources, ...twitchResources];
        if (interactive) {
          yield* runTui(script, resources, parsed);
        } else {
          yield* runScript(script, resources, parsed);
        }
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
        const packages = filterPackages([corePackage, obsPackage, twitchPackage], Option.getOrUndefined(query));
        if (packages.length === 0) {
          return yield* Effect.fail(
            new Error(`Unknown package "${Option.getOrUndefined(query) ?? ""}"`),
          );
        }
        if (json) {
          yield* Console.log(JSON.stringify({ packages }));
          return;
        }
        for (const pkg of packages) {
          for (const line of formatPackage(pkg)) yield* Console.log(line);
        }
      }),
    );
  }),
);

const cli = Command.make("ballast").pipe(
  Command.withDescription("Run and check Ballast scripts"),
  Command.withSubcommands([
    checkCommand,
    inspectCommand,
    planCommand,
    preflightCommand,
    runCommand,
    schemaCommand,
  ]),
);

cli.pipe(
  Command.run({ version: "0.1.0" }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
