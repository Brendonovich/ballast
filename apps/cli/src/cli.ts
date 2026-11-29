import { hostname } from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";
import {
  decodeManifest,
  diff,
  plan,
  planProject,
  resolveProjectEntry,
} from "@ballast/planner";
import { CODING_AGENTS } from "@ballast/agent-protocol";
import { parseShareInput, shareLink } from "@ballast/agent-protocol";
import type { LiveAgentClient } from "./service/client.ts";
import { withAgentClient } from "./service/client.ts";
import {
  ensureService,
  findRunningServices,
  stopService,
} from "./service/background.ts";
import type { RunningService } from "./service/background.ts";
import {
  isLoopbackUrl,
  readEnvironment,
  readServiceConfig,
  resolveServeOptions,
  resolveServiceDirectories,
  resolveServiceVersion,
  resolveStateDir,
  saveServiceConfig,
  serviceConfigPath,
  serviceJsonPath,
  serviceLinks,
} from "./service/config.ts";
import type { Environment, ServiceConfigUpdate, ServiceRegistration } from "./service/config.ts";
import { runServe } from "./service/server.ts";
import { normalizeShareServer } from "./service/share-servers.ts";
import { parseAssignment } from "./connection-config.ts";
import type { ConnectionOptions } from "./connection-config.ts";
import { runScript } from "./run.ts";
import {
  ConnectionManager,
  ConnectionManagerLive,
} from "./service/connections.ts";
import type { ConnectionMode } from "@ballast/agent-protocol";
import { defaultOpenUrl } from "@ballast/integration-sdk";
import { resolveDataDir } from "@ballast/cloud-client";
import { makeCliCloudHost } from "./cloud-host.ts";
import { RELEASE_CHANNELS, upgradeRelease } from "./upgrade.ts";
import type { CliServices } from "./platform.ts";

const formatError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
};

const attempt = <A>(run: () => A): Effect.Effect<A, Error> =>
  Effect.try({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(formatError(cause))),
  });

const printJson = (value: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  });

const valueOf = <A>(value: Option.Option<A>): A | undefined => Option.getOrUndefined(value);

const resolveDir = (path: Path.Path): Effect.Effect<string> =>
  path.fromFileUrl(new URL(".", import.meta.url)).pipe(Effect.orDie);

const readManifest = (
  path: string,
): Effect.Effect<ReturnType<typeof decodeManifest>, Error, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const content = yield* fs.readFileString(path).pipe(
      Effect.mapError(
        (cause) =>
          new Error(`Could not read previous manifest "${path}": ${cause.message}`),
      ),
    );
    return yield* Effect.try({
      try: () => decodeManifest(JSON.parse(content)),
      catch: (cause) =>
        new Error(
          `Could not read previous manifest "${path}": ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    });
  });

const entryFor = (
  path: string,
): Effect.Effect<string, Error, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(path).pipe(
      Effect.mapError((cause) => new Error(cause.message)),
    );
    if (info.type !== "Directory") return path;
    return (yield* resolveProjectEntry(path).pipe(
      Effect.mapError((error) => new Error(error.message)),
    )).entryFile;
  });

const assignments = (
  values: ReadonlyArray<string>,
  option: string,
): Map<string, string> => {
  const result = new Map<string, string>();
  for (const value of values) {
    const parsed = parseAssignment(value, option);
    result.set(parsed.key, parsed.value);
  }
  return result;
};

const isConnectionMode = (value: string): value is ConnectionMode =>
  value === "auto" || value === "cloud" || value === "local-app";

const parseConnectionMode = (value: string): { readonly key: string; readonly mode: ConnectionMode } => {
  const separator = value.indexOf("=");
  const rawMode = separator === -1 ? value : value.slice(separator + 1);
  const mode = rawMode === "local" ? "local-app" : rawMode;
  if (!isConnectionMode(mode)) {
    throw new Error(
      `Invalid --connection-mode "${value}"; expected auto, local (local-app) or cloud`,
    );
  }
  return { key: separator === -1 ? "" : value.slice(0, separator), mode };
};

/** Scopes one manifest needs from one integration slot. */
const scopesFor = (
  manifest: import("@ballast/core").Manifest,
  integration: string,
  slot: string,
): ReadonlyArray<string> => [
  ...new Set([
    ...manifest.topics
      .filter((topic) => topic.integration === integration && topic.slot === slot)
      .flatMap((topic) => topic.scopes),
    ...manifest.requests
      .filter((request) => request.integration === integration && request.slot === slot)
      .flatMap((request) => request.scopes),
  ]),
];

/** Run against the background service, starting it first when none is running. */
const useService = <A, E>(
  use: (client: LiveAgentClient) => Effect.Effect<A, E>,
): Effect.Effect<A, Error, CliServices> =>
  Effect.gen(function* () {
    const explicit = yield* readEnvironment(["BALLAST_SERVICE_URL"]);
    if (explicit["BALLAST_SERVICE_URL"] === undefined) {
      const ensured = yield* ensureService();
      if (ensured.started) {
        console.error(`Started the Ballast service in the background (pid ${ensured.registration.pid})`);
      }
    }
    return yield* withAgentClient(use);
  }).pipe(
    Effect.mapError((error) => new Error(formatError(error))),
  );

const ConnectionFlags = {
  connection: Flag.String("connection").pipe(
    Flag.withMetavar("integration/slot=url"),
    Flag.withDescription("Set a connection URL (repeatable)"),
    Flag.atMost(100),
  ),
  connectionSecret: Flag.String("connection-secret").pipe(
    Flag.withMetavar("integration/slot=secret"),
    Flag.withDescription("Set a connection secret (repeatable)"),
    Flag.atMost(100),
  ),
} as const;

const ConnectionOptionsFor = (input: {
  readonly connection: ReadonlyArray<string>;
  readonly connectionSecret: ReadonlyArray<string>;
}): ConnectionOptions => ({
  connections: assignments(input.connection, "--connection"),
  secrets: assignments(input.connectionSecret, "--connection-secret"),
});

const serviceEnvironmentKeys = [
  "BALLAST_STATE_DIR",
  "BALLAST_DATA_DIR",
  "BALLAST_LOG_DIR",
  "BALLAST_SERVICE_URL",
  "BALLAST_SERVICE_TOKEN",
  "BALLAST_SERVICE_PORT",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "LOCALAPPDATA",
  "HOME",
] as const;

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------

const serve = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(
      Flag.withDescription("Port to listen on; overrides the saved config (0 picks a free port)"),
      Flag.optional,
    ),
    host: Flag.String("host").pipe(
      Flag.withDescription("Interface to bind; overrides the saved config (default 127.0.0.1)"),
      Flag.withMetavar("host"),
      Flag.optional,
    ),
    dev: Flag.Boolean("dev").pipe(
      Flag.withDescription("Serve the development UI"),
      Flag.withDefault(false),
    ),
    supervised: Flag.Boolean("supervised").pipe(
      Flag.withDescription("Exit when the parent process closes stdin"),
      Flag.withDefault(false),
    ),
    stateDir: Flag.String("state-dir").pipe(
      Flag.withDescription("Directory for service.json and the service lock"),
      Flag.optional,
    ),
    dataDir: Flag.String("data-dir").pipe(
      Flag.withDescription("Directory for projects, connections and secrets"),
      Flag.optional,
    ),
    webDir: Flag.String("web-dir").pipe(
      Flag.withDescription("Directory containing the built web UI"),
      Flag.optional,
    ),
    logDir: Flag.String("log-dir").pipe(
      Flag.withDescription("Directory for service logs"),
      Flag.optional,
    ),
    cloud: Flag.String("cloud").pipe(
      Flag.withDescription("Ballast cloud URL"),
      Flag.optional,
    ),
    shareServer: Flag.String("share-server").pipe(
      Flag.withDescription("Default share server URL"),
      Flag.optional,
    ),
    trustedOrigin: Flag.String("trusted-origin").pipe(
      Flag.withDescription("Origin a reverse proxy may use (repeatable)"),
      Flag.withMetavar("origin"),
      Flag.atMost(100),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const options = yield* resolveServeOptions({
        ...(valueOf(input.port) === undefined ? {} : { port: valueOf(input.port) }),
        ...(valueOf(input.host) === undefined ? {} : { host: valueOf(input.host) }),
        dev: input.dev,
        supervised: input.supervised,
        ...(valueOf(input.stateDir) === undefined ? {} : { stateDir: valueOf(input.stateDir) }),
        ...(valueOf(input.dataDir) === undefined ? {} : { dataDir: valueOf(input.dataDir) }),
        ...(valueOf(input.webDir) === undefined ? {} : { webDir: valueOf(input.webDir) }),
        ...(valueOf(input.logDir) === undefined ? {} : { logDir: valueOf(input.logDir) }),
        ...(valueOf(input.cloud) === undefined ? {} : { cloudUrl: valueOf(input.cloud) }),
        ...(valueOf(input.shareServer) === undefined ? {} : { shareServer: valueOf(input.shareServer) }),
        trustedOrigins: input.trustedOrigin,
      });
      const code = yield* runServe(options);
      if (code !== 0) process.exitCode = code;
    }),
);

// ---------------------------------------------------------------------------
// mcp
// ---------------------------------------------------------------------------

const mcp = Command.make(
  "mcp",
  {
    stateDir: Flag.String("state-dir").pipe(Flag.withDescription("Directory containing service.json"), Flag.optional),
    dataDir: Flag.String("data-dir").pipe(Flag.withDescription("Directory for connections and secrets"), Flag.optional),
    url: Flag.String("url").pipe(
      Flag.withAlias("service-url"),
      Flag.withDescription("Service URL to connect to"),
      Flag.optional,
    ),
    token: Flag.String("token").pipe(
      Flag.withAlias("service-token"),
      Flag.withDescription("Service token"),
      Flag.optional,
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.tryPromise({
        try: async () => {
          const mcpModule = await import("@ballast/mcp");
          const env = await Effect.runPromise(
            readEnvironment([
              "HOME",
              "USERPROFILE",
              "APPDATA",
              "LOCALAPPDATA",
              "BALLAST_DATA_DIR",
              "BALLAST_STATE_DIR",
              "BALLAST_SERVICE_URL",
              "BALLAST_SERVICE_TOKEN",
              "XDG_DATA_HOME",
              "XDG_STATE_HOME",
            ]),
          );
          const args: Array<string> = [];
          for (const [name, value] of [
            ["--state-dir", valueOf(input.stateDir)],
            ["--data-dir", valueOf(input.dataDir)],
            ["--url", valueOf(input.url)],
            ["--token", valueOf(input.token)],
          ] as const) {
            if (value !== undefined) args.push(name, value);
          }
          await mcpModule.runMcpCli({
            args,
            env,
            platform: process.platform,
            home: env["HOME"] ?? (await Effect.runPromise(fs.realPath("."))),
          });
        },
        catch: (cause) => new Error(formatError(cause)),
      });
    }),
);

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

const status = Command.make("status", {}, () =>
  withAgentClient((client) =>
    Effect.gen(function* () {
      const info = yield* client.GetServiceInfo();
      const health = yield* client.GetHealth();
      console.log(
        `Ballast ${info.version} (api ${info.apiVersion}) pid ${info.pid} at ${info.stateDir}`,
      );
      console.log(
        `healthy: ${health.ok} · projects ${health.projects.total} (${health.projects.running} running, ${health.projects.needsConsent} need consent, ${health.projects.error} error) · connections ${health.connections.connected}/${health.connections.total} · cloud ${health.cloud}`,
      );
      yield* printJson({ info, health });
    }),
  ).pipe(Effect.mapError((error) => new Error(formatError(error)))),
);

// ---------------------------------------------------------------------------
// projects
// ---------------------------------------------------------------------------

const projectsList = Command.make("list", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.ListProjects()));
  }),
);

const projectsGet = Command.make(
  "get",
  { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
  (input) =>
    Effect.gen(function* () {
      yield* printJson(yield* useService((client) => client.GetProject({ projectId: input.id })));
    }),
);

const projectsCreate = Command.make(
  "create",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Project name")),
    dir: Flag.String("dir").pipe(Flag.withDescription("Directory to create the project in"), Flag.optional),
    artifact: Flag.Boolean("artifact").pipe(
      Flag.withDescription("Create a project that serves an artifact"),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const directory = valueOf(input.dir);
      const detail = yield* useService((client) =>
        client.CreateProject({
          name: input.name,
          ...(directory === undefined ? {} : { directory }),
          ...(input.artifact ? { artifact: true } : {}),
        }),
      );
      console.log(`created ${detail.summary.id} at ${detail.summary.root}`);
      yield* printJson(detail);
    }),
);

const projectsAdd = Command.make(
  "add",
  {
    path: Argument.String("path").pipe(Argument.withDescription("Project directory")),
    name: Flag.String("name").pipe(Flag.withDescription("Project name"), Flag.optional),
  },
  (input) =>
    Effect.gen(function* () {
      const name = valueOf(input.name);
      yield* printJson(
        yield* useService((client) =>
          client.AddProject({ path: input.path, ...(name === undefined ? {} : { name }) }),
        ),
      );
    }),
);

const projectsRemove = Command.make(
  "remove",
  { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
  (input) =>
    Effect.gen(function* () {
      yield* useService((client) => client.RemoveProject({ projectId: input.id }));
      console.log(`removed ${input.id}`);
    }),
);

const projectsAgents = Command.make(
  "agents",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Project id")),
    agents: Argument.String("agent").pipe(
      Argument.withDescription("Coding agent to configure (opencode, claude-code, codex, ...)"),
      Argument.variadic(),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const agents = yield* attempt(() =>
        input.agents.map((name) => {
          const agent = CODING_AGENTS.find((candidate) => candidate === name);
          if (agent === undefined) {
            throw new Error(`unknown agent "${name}"; expected one of ${CODING_AGENTS.join(", ")}`);
          }
          return agent;
        }),
      );
      const setup = yield* useService((client) =>
        agents.length === 0
          ? client.GetProjectAgentSetup({ projectId: input.id })
          : client.WriteProjectAgentConfigs({ projectId: input.id, agents }),
      );
      for (const agent of setup.agents) {
        console.log(`${agent.configured ? "✓" : " "} ${agent.agent.padEnd(12)} ${agent.file}`);
      }
      console.log(`MCP launcher: ${setup.launcher.command}`);
    }),
);

const projectsConsents = Command.make("consents", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.ListProjectConsents({})));
  }),
);

const consentDecision = (sub: "approve" | "reject") =>
  Command.make(
    sub,
    { id: Argument.String("consent-id").pipe(Argument.withDescription("Consent id")) },
    (input) =>
      Effect.gen(function* () {
        yield* printJson(
          yield* useService((client) =>
            sub === "approve"
              ? client.ApproveProjectConsent({ consentId: input.id })
              : client.RejectProjectConsent({ consentId: input.id }),
          ),
        );
      }),
  );

const projectAction = (sub: "start" | "stop" | "restart" | "plan") =>
  Command.make(
    sub,
    { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
    (input) =>
      Effect.gen(function* () {
        const detail = yield* useService((client) =>
          sub === "start"
            ? client.StartProject({ projectId: input.id })
            : sub === "stop"
              ? client.StopProject({ projectId: input.id })
              : sub === "restart"
                ? client.RestartProject({ projectId: input.id })
                : client.PlanProject({ projectId: input.id }),
        );
        yield* printJson(detail);
      }),
  );

const shareProject = (sub: "share" | "deploy") =>
  Command.make(
    sub,
    {
      id: Argument.String("id").pipe(Argument.withDescription("Project id")),
      message: Flag.String("message").pipe(Flag.withDescription("Commit message"), Flag.optional),
      server: Flag.String("server").pipe(Flag.withDescription("Share server URL"), Flag.optional),
    },
    (input) =>
      Effect.gen(function* () {
        const message = valueOf(input.message);
        const server = valueOf(input.server);
        const result = yield* useService((client) => {
          const request = {
            projectId: input.id,
            ...(message === undefined ? {} : { message }),
            ...(server === undefined ? {} : { server }),
          };
          return sub === "share" ? client.ShareProject(request) : client.DeployProject(request);
        });
        console.log(
          result.deployed
            ? `deployed ${result.sha.slice(0, 12)} to ${result.server} (${result.files} files, ${result.bytes} bytes)`
            : `no changes since ${result.sha.slice(0, 12)}; nothing deployed`,
        );
        console.log(
          `share code: ${result.shareCode}  (anyone with the share link ${shareLink(result.server, result.shareCode)} can subscribe; no sign-in needed)`,
        );
        yield* printJson(result);
      }),
  );

const projectsSubscribe = Command.make(
  "subscribe",
  {
    input: Argument.String("share-link").pipe(
      Argument.withDescription("Share link or share code"),
    ),
    server: Flag.String("server").pipe(Flag.withDescription("Share server URL"), Flag.optional),
    dir: Flag.String("dir").pipe(Flag.withDescription("Directory to subscribe into"), Flag.optional),
    name: Flag.String("name").pipe(Flag.withDescription("Project name"), Flag.optional),
  },
  (input) =>
    Effect.gen(function* () {
      const parsed = yield* attempt(() => parseShareInput(input.input));
      if (parsed === undefined) {
        return yield* Effect.fail(new Error("projects subscribe requires a share link or share code"));
      }
      const directory = valueOf(input.dir);
      const name = valueOf(input.name);
      const server = parsed.server ?? valueOf(input.server);
      const detail = yield* useService((client) =>
        client.SubscribeProject({
          shareCode: parsed.shareCode,
          ...(server === undefined ? {} : { server }),
          ...(directory === undefined ? {} : { directory }),
          ...(name === undefined ? {} : { name }),
        }),
      );
      console.log(
        `subscribed as ${detail.summary.id} at ${detail.summary.root} (read-only; stopped until you start it)`,
      );
      yield* printJson(detail);
    }),
);

const projectsCheckUpdate = Command.make(
  "check-update",
  { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
  (input) =>
    Effect.gen(function* () {
      const result = yield* useService((client) => client.CheckProjectUpdate({ projectId: input.id }));
      console.log(
        result.available === undefined
          ? `up to date at ${result.installedSha.slice(0, 12)}`
          : `update available: ${result.installedSha.slice(0, 12)} -> ${result.available.sha.slice(0, 12)}${result.available.message === null ? "" : " — " + result.available.message}`,
      );
      yield* printJson(result);
    }),
);

const projectsUpdate = Command.make(
  "update",
  { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
  (input) =>
    Effect.gen(function* () {
      const result = yield* useService((client) => client.ApplyProjectUpdate({ projectId: input.id }));
      if (result.overwritten.length > 0) {
        console.warn(`warning: overwrote local changes to ${result.overwritten.join(", ")}`);
      }
      console.log(
        `updated ${result.fromSha.slice(0, 12)} -> ${result.toSha.slice(0, 12)}: ${result.changed.length} changed, ${result.deleted.length} deleted, ${result.bytes} bytes${result.restarted ? ", restarted once" : ""}`,
      );
      yield* printJson(result);
    }),
);

const projectsUnsubscribe = Command.make(
  "unsubscribe",
  { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
  (input) =>
    Effect.gen(function* () {
      yield* printJson(yield* useService((client) => client.UnsubscribeProject({ projectId: input.id })));
    }),
);

const projects = Command.make("projects", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.ListProjects()));
  }),
).pipe(
  Command.withDescription("Manage projects"),
  Command.withSubcommands([
    projectsList,
    projectsGet,
    projectsCreate,
    projectsAdd,
    projectsRemove,
    projectsAgents,
    projectsConsents,
    consentDecision("approve"),
    consentDecision("reject"),
    projectAction("start"),
    projectAction("stop"),
    projectAction("restart"),
    projectAction("plan"),
    shareProject("share"),
    shareProject("deploy"),
    projectsSubscribe,
    projectsCheckUpdate,
    projectsUpdate,
    projectsUnsubscribe,
  ]),
);

// ---------------------------------------------------------------------------
// dependencies
// ---------------------------------------------------------------------------

const dependenciesProject = (sub: "list" | "install") =>
  Command.make(
    sub,
    { id: Argument.String("id").pipe(Argument.withDescription("Project id")) },
    (input) =>
      Effect.gen(function* () {
        const result = yield* useService((client) =>
          sub === "list"
            ? client.ListProjectDependencies({ projectId: input.id })
            : client.InstallProjectDependencies({ projectId: input.id }),
        );
        yield* printJson(result);
      }),
  );

const dependenciesAdd = Command.make(
  "add",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Project id")),
    package: Argument.String("package").pipe(Argument.withDescription("Package name")),
    spec: Argument.String("spec").pipe(Argument.withDescription("Version or spec"), Argument.optional),
  },
  (input) =>
    Effect.gen(function* () {
      const spec = valueOf(input.spec);
      yield* printJson(
        yield* useService((client) =>
          client.AddProjectDependency({
            projectId: input.id,
            package: input.package,
            ...(spec === undefined ? {} : { spec }),
          }),
        ),
      );
    }),
);

const dependenciesRemove = Command.make(
  "remove",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Project id")),
    package: Argument.String("package").pipe(Argument.withDescription("Package name")),
  },
  (input) =>
    Effect.gen(function* () {
      yield* printJson(
        yield* useService((client) =>
          client.RemoveProjectDependency({ projectId: input.id, name: input.package }),
        ),
      );
    }),
);

const dependencies = Command.make("dependencies", {}).pipe(
  Command.withDescription("Manage project dependencies"),
  Command.withSubcommands([
    dependenciesProject("list"),
    dependenciesProject("install"),
    dependenciesAdd,
    dependenciesRemove,
  ]),
);

// ---------------------------------------------------------------------------
// connections
// ---------------------------------------------------------------------------

const connectionsList = Command.make("list", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.ListConnections()));
  }),
);

const connectionAction = (sub: "get" | "connect" | "disconnect" | "auth") =>
  Command.make(
    sub,
    { id: Argument.String("id").pipe(Argument.withDescription("Connection id")) },
    (input) =>
      Effect.gen(function* () {
        yield* printJson(
          yield* useService((client): Effect.Effect<unknown, unknown> => {
            if (sub === "get") return client.GetConnection({ connectionId: input.id });
            if (sub === "connect") return client.ConnectConnection({ connectionId: input.id });
            if (sub === "disconnect") return client.DisconnectConnection({ connectionId: input.id });
            return client.StartConnectionAuth({ connectionId: input.id });
          }),
        );
      }),
  );

const connectionsConfigure = Command.make(
  "configure",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Connection id")),
    values: Argument.String("key=value").pipe(
      Argument.withDescription("Configuration value (repeatable)"),
      Argument.variadic(),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const values = yield* attempt(() =>
        input.values.map((arg) => {
          const index = arg.indexOf("=");
          if (index <= 0) throw new Error(`Invalid assignment "${arg}"; expected key=value`);
          return { key: arg.slice(0, index), value: arg.slice(index + 1) };
        }),
      );
      yield* printJson(
        yield* useService((client) =>
          client.ConfigureConnection({ connectionId: input.id, values }),
        ),
      );
    }),
);

const connections = Command.make("connections", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.ListConnections()));
  }),
).pipe(
  Command.withDescription("Manage connections"),
  Command.withSubcommands([
    connectionsList,
    connectionAction("get"),
    connectionAction("connect"),
    connectionAction("disconnect"),
    connectionAction("auth"),
    connectionsConfigure,
  ]),
);

// ---------------------------------------------------------------------------
// cloud
// ---------------------------------------------------------------------------

const cloudStatus = Command.make("status", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.GetCloudStatus()));
  }),
);

const cloudLogin = Command.make(
  "login",
  {
    machineName: Flag.String("machine-name").pipe(
      Flag.withDescription("Name shown in the cloud"),
      Flag.optional,
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const name = valueOf(input.machineName) ?? "Ballast machine";
      const started = yield* useService((client) => client.BeginCloudLogin({ machineName: name }));
      console.log(
        "Open " +
          started.verificationUri +
          " and enter " +
          started.userCode +
          ", or open " +
          (started.verificationUriComplete ?? started.verificationUri) +
          "\n  This code expires in " +
          Math.round((started.expiresAt - Date.now()) / 60_000) +
          " minutes.",
      );
      while (Date.now() < started.expiresAt) {
        yield* Effect.sleep("1 second");
        const status = yield* useService((client) => client.GetCloudStatus());
        if (status.state === "signed-in") {
          console.log("signed in as @" + (status.account?.login ?? "unknown"));
          return;
        }
        if (status.state === "error" && status.error !== undefined)
          return yield* Effect.fail(new Error(status.error));
      }
      return yield* Effect.fail(new Error("The sign-in code expired; run ballast cloud login again"));
    }),
).pipe(Command.withAlias("begin"));

const cloudLogout = Command.make("logout", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.SignOutCloud()));
  }),
).pipe(Command.withAlias("unpair"));

const cloud = Command.make("cloud", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.GetCloudStatus()));
  }),
).pipe(
  Command.withDescription("Sign this machine in to the Ballast cloud (Twitch, webhooks, relay and sharing)"),
  Command.withSubcommands([cloudStatus, cloudLogin, cloudLogout]),
);

// ---------------------------------------------------------------------------
// shares
// ---------------------------------------------------------------------------

const sharesStatus = Command.make("status", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.GetShareServers()));
  }),
);

const sharesLogin = Command.make(
  "login",
  {
    server: Flag.String("server").pipe(Flag.withDescription("Share server URL"), Flag.optional),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Open the sign-in page in the browser"),
      Flag.withDefault(true),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const server = valueOf(input.server);
      const current = yield* useService((client) => client.GetShareServers());
      const wanted = server === undefined ? current.defaultServer : normalizeShareServer(server);
      const entry = wanted === undefined ? undefined : current.servers.find((candidate) => candidate.url === wanted);
      if (entry?.user !== undefined) {
        console.log(
          "already signed in to " +
            entry.url +
            " as " +
            (entry.user.username ?? entry.user.name ?? entry.user.id) +
            (entry.viaCloud === true ? " (sharing uses your cloud sign-in)" : ""),
        );
        return;
      }
      const target = server === undefined ? {} : { server };
      const started = yield* useService((client) => client.BeginShareSignIn(target));
      console.log(
        `Sign in to ${started.server}: open ${started.verificationUri} and enter ${started.userCode}`,
      );
      if (input.open) yield* defaultOpenUrl(started.verificationUriComplete ?? started.verificationUri);
      while (Date.now() < started.expiresAt) {
        yield* Effect.sleep("1 second");
        const status = yield* useService((client) => client.GetShareServers());
        const entry = status.servers.find((candidate) => candidate.url === started.server);
        if (entry?.user !== undefined && (entry.signedInAt ?? 0) >= started.expiresAt - 15 * 60_000) {
          console.log(`signed in as ${entry.user.username ?? entry.user.name ?? entry.user.id}`);
          return;
        }
      }
      return yield* Effect.fail(new Error("The sign-in expired; run ballast shares login again"));
    }),
);

const sharesLogout = Command.make(
  "logout",
  {
    server: Flag.String("server").pipe(Flag.withDescription("Share server URL"), Flag.optional),
  },
  (input) =>
    Effect.gen(function* () {
      const status = yield* useService((client) => client.GetShareServers());
      const server = valueOf(input.server);
      const url = server ?? status.defaultServer;
      if (url === undefined) return yield* Effect.fail(new Error("shares logout requires --server <url>"));
      yield* printJson(yield* useService((client) => client.SignOutShareServer({ server: url })));
    }),
);

const sharesDefault = Command.make(
  "default",
  {
    url: Argument.String("url").pipe(Argument.withDescription("Share server URL"), Argument.optional),
  },
  (input) =>
    Effect.gen(function* () {
      const url = valueOf(input.url);
      yield* printJson(
        yield* useService((client) =>
          client.SetDefaultShareServer(url === undefined ? {} : { server: url }),
        ),
      );
    }),
);

const shares = Command.make("shares", {}, () =>
  Effect.gen(function* () {
    yield* printJson(yield* useService((client) => client.GetShareServers()));
  }),
).pipe(
  Command.withDescription("Manage share servers (the Ballast cloud uses your cloud sign-in)"),
  Command.withSubcommands([sharesStatus, sharesLogin, sharesLogout, sharesDefault]),
);

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

const ServiceDirFlags = {
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription("State directory of the service to act on"),
    Flag.optional,
  ),
  dataDir: Flag.String("data-dir").pipe(
    Flag.withDescription("Data directory of the service to act on"),
    Flag.optional,
  ),
} as const;

const ServiceConfigFlags = {
  host: Flag.String("host").pipe(
    Flag.withDescription("Bind this interface (saved, used when no flag or env overrides it)"),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withDescription("Listen on this port (saved; 0 picks a free port)"),
    Flag.optional,
  ),
  trustedOrigin: Flag.String("trusted-origin").pipe(
    Flag.withDescription("Also admit this exact origin in Host and Origin (saved; repeatable)"),
    Flag.withMetavar("origin"),
    Flag.atMost(100),
  ),
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Remove the saved host and port"),
    Flag.withDefault(false),
  ),
} as const;

const ServiceStartFlags = { ...ServiceDirFlags, ...ServiceConfigFlags } as const;

/** Persist --host/--port for start/restart; config on disk is read by `serve`. */
const saveConfigFlags = (
  stateDir: string,
  input: {
    readonly host?: Option.Option<string> | undefined;
    readonly port?: Option.Option<number> | undefined;
    readonly trustedOrigin?: ReadonlyArray<string> | undefined;
    readonly reset?: boolean | undefined;
  },
): Effect.Effect<boolean, Error, CliServices> =>
  Effect.gen(function* () {
    const host = input.host === undefined ? undefined : valueOf(input.host);
    const port = input.port === undefined ? undefined : valueOf(input.port);
    const trustedOrigin = input.trustedOrigin ?? [];
    if (
      host === undefined &&
      port === undefined &&
      trustedOrigin.length === 0 &&
      input.reset !== true
    ) {
      return false;
    }
    const path = yield* Path.Path;
    const update: ServiceConfigUpdate = {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(trustedOrigin.length === 0 ? {} : { trustedOrigins: trustedOrigin }),
      ...(input.reset === true ? { reset: true } : {}),
    };
    yield* saveServiceConfig(stateDir, update).pipe(
      Effect.mapError((error) => new Error(formatError(error))),
    );
    console.log("saved service config " + serviceConfigPath(path, stateDir));
    return true;
  });

const serviceAction = (
  sub: "start" | "stop" | "restart" | "status",
  input: {
    readonly stateDir: Option.Option<string>;
    readonly dataDir: Option.Option<string>;
    readonly host?: Option.Option<string> | undefined;
    readonly port?: Option.Option<number> | undefined;
    readonly trustedOrigin?: ReadonlyArray<string> | undefined;
    readonly reset?: boolean | undefined;
  },
): Effect.Effect<void, Error, CliServices> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const base = yield* readEnvironment(serviceEnvironmentKeys);
    const stateArg = valueOf(input.stateDir);
    const dataArg = valueOf(input.dataDir);
    const env: Environment = {
      ...base,
      ...(stateArg === undefined ? {} : { BALLAST_STATE_DIR: path.resolve(stateArg) }),
      ...(dataArg === undefined ? {} : { BALLAST_DATA_DIR: path.resolve(dataArg) }),
    };
    const saved =
      sub === "start" || sub === "restart"
        ? yield* saveConfigFlags(resolveStateDir(path, env), input)
        : false;
    const describe = (registration: ServiceRegistration): string =>
      `Ballast ${registration.version} pid ${registration.pid} at ${registration.url}`;
    const describeTarget = (service: RunningService): string =>
      `service.json ${service.file} (pid ${service.registration.pid}, ${service.registration.url})`;
    const targets = yield* findRunningServices(env);
    const requireOne = (): Effect.Effect<RunningService | undefined, Error> => {
      if (targets.length <= 1) return Effect.succeed(targets[0]);
      for (const target of targets) console.error("found " + describeTarget(target));
      return Effect.fail(
        new Error(
          "More than one running service matches; pass --state-dir <dir> or --data-dir <dir> to choose one",
        ),
      );
    };
    const directories = () =>
      resolveServiceDirectories(path, env)
        .map((directory) => serviceJsonPath(path, directory))
        .join(", ");

    if (sub === "start") {
      const target = yield* requireOne();
      if (target !== undefined) {
        console.log("already running: " + describeTarget(target));
        if (saved) console.log("run `ballast service restart` to apply the saved settings");
        return;
      }
      console.log("starting service (service.json " + serviceJsonPath(path, resolveStateDir(path, env)) + ")");
      const ensured = yield* ensureService(env);
      console.log("started " + describeTarget(ensured));
      return;
    }
    if (sub === "stop") {
      const target = yield* requireOne();
      if (target === undefined) {
        console.log("service is not running (looked for " + directories() + ")");
        return;
      }
      console.log("stopping " + describeTarget(target));
      const stopped = yield* stopService(env);
      console.log(stopped === undefined ? "service is not running" : "stopped " + describe(stopped));
      return;
    }
    if (sub === "restart") {
      const target = yield* requireOne();
      if (target === undefined) {
        console.log("starting service (service.json " + serviceJsonPath(path, resolveStateDir(path, env)) + ")");
      } else {
        console.log("restarting " + describeTarget(target));
        yield* stopService(env);
      }
      const ensured = yield* ensureService(env);
      console.log((target === undefined ? "started " : "restarted ") + describeTarget(ensured));
      return;
    }
    if (targets.length === 0) {
      console.log("stopped (looked for " + directories() + ")");
      return;
    }
    for (const target of targets) console.log("running " + describeTarget(target));
    if (targets.length > 1) {
      console.log("multiple services match; pass --state-dir <dir> or --data-dir <dir> to choose one");
    }
  }).pipe(Effect.mapError((error) => new Error(formatError(error))));

const serviceConfigShow = Command.make(
  "config",
  { ...ServiceDirFlags, ...ServiceConfigFlags },
  (input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const base = yield* readEnvironment(serviceEnvironmentKeys);
      const stateArg = valueOf(input.stateDir);
      const dataArg = valueOf(input.dataDir);
      const env: Environment = {
        ...base,
        ...(stateArg === undefined ? {} : { BALLAST_STATE_DIR: path.resolve(stateArg) }),
        ...(dataArg === undefined ? {} : { BALLAST_DATA_DIR: path.resolve(dataArg) }),
      };
      const stateDir = resolveStateDir(path, env);
      const file = serviceConfigPath(path, stateDir);
      const host = valueOf(input.host);
      const port = valueOf(input.port);
      const trustedOrigins = input.trustedOrigin;
      const writing =
        input.reset || host !== undefined || port !== undefined || trustedOrigins.length > 0;
      const saved = writing
        ? yield* saveServiceConfig(stateDir, {
            ...(host === undefined ? {} : { host }),
            ...(port === undefined ? {} : { port }),
            ...(trustedOrigins.length === 0 ? {} : { trustedOrigins }),
            ...(input.reset ? { reset: true } : {}),
          })
        : yield* readServiceConfig(stateDir);
      console.log((writing ? "saved " : "config ") + file);
      console.log(
        "host " +
          (saved.host === undefined ? "127.0.0.1 (default)" : saved.host) +
          (env["BALLAST_SERVICE_HOST"] === undefined
            ? ""
            : " (BALLAST_SERVICE_HOST=" + env["BALLAST_SERVICE_HOST"] + " overrides)"),
      );
      console.log(
        "port " +
          (saved.port === undefined ? "0 (default, a free port)" : String(saved.port)) +
          (env["BALLAST_SERVICE_PORT"] === undefined
            ? ""
            : " (BALLAST_SERVICE_PORT=" + env["BALLAST_SERVICE_PORT"] + " overrides)"),
      );
      console.log(
        "trusted origins " +
          (saved.trustedOrigins === undefined || saved.trustedOrigins.length === 0
            ? "none"
            : saved.trustedOrigins.join(", ")) +
          (env["BALLAST_TRUSTED_ORIGINS"] === undefined
            ? ""
            : " (BALLAST_TRUSTED_ORIGINS=" +
              env["BALLAST_TRUSTED_ORIGINS"] +
              " also applies)"),
      );
      if (writing) console.log("run `ballast service restart` to apply");
    }).pipe(Effect.mapError((error) => new Error(formatError(error)))),
);

/** Print links that open the running service in a browser. */
const servicePairShow = Command.make("pair", ServiceDirFlags, (input) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const base = yield* readEnvironment(serviceEnvironmentKeys);
    const stateArg = valueOf(input.stateDir);
    const dataArg = valueOf(input.dataDir);
    const env: Environment = {
      ...base,
      ...(stateArg === undefined ? {} : { BALLAST_STATE_DIR: path.resolve(stateArg) }),
      ...(dataArg === undefined ? {} : { BALLAST_DATA_DIR: path.resolve(dataArg) }),
    };
    const targets = yield* findRunningServices(env);
    const target = targets[0];
    if (target === undefined) {
      return yield* Effect.fail(
        new Error("The Ballast service is not running; run `ballast service start`"),
      );
    }
    if (targets.length > 1) {
      for (const other of targets) {
        console.error(
          `service.json ${other.file} (pid ${other.registration.pid}, ${other.registration.url})`,
        );
      }
      return yield* Effect.fail(
        new Error(
          "More than one running service matches; pass --state-dir <dir> or --data-dir <dir> to choose one",
        ),
      );
    }
    // Services from before origins were registered still read the saved config,
    // so fall back to it rather than printing loopback only.
    const saved = yield* readServiceConfig(path.dirname(target.file)).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const links = serviceLinks({
      url: target.registration.url,
      token: target.registration.token,
      trustedOrigins: target.registration.trustedOrigins ?? saved?.trustedOrigins ?? [],
    });
    for (const link of links) console.log(link);
    if (!links.every(isLoopbackUrl)) return;
    const loopback = new URL(links[0] ?? target.registration.url);
    const port = loopback.port === "" ? "80" : loopback.port;
    console.error("");
    console.error("Only this machine can reach the service. Over SSH, forward the port and open the link there:");
    console.error(`  ssh -L ${port}:127.0.0.1:${port} <host>`);
  }).pipe(Effect.mapError((error) => new Error(formatError(error)))),
);

const service = Command.make("service", {}).pipe(
  Command.withDescription("Manage the background service"),
  Command.withSubcommands([
    Command.make("start", ServiceStartFlags, (input) => serviceAction("start", input)),
    Command.make("stop", ServiceDirFlags, (input) => serviceAction("stop", input)),
    Command.make("restart", ServiceStartFlags, (input) => serviceAction("restart", input)),
    Command.make("status", ServiceDirFlags, (input) => serviceAction("status", input)),
    serviceConfigShow,
    servicePairShow,
  ]),
);

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

const planCommand = Command.make(
  "plan",
  {
    entry: Argument.String("entry").pipe(Argument.withDescription("Script entry or project directory")),
    diff: Flag.String("diff").pipe(
      Flag.withDescription("Compare against a previously saved manifest"),
      Flag.withMetavar("manifest.json"),
      Flag.optional,
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const info = yield* fs.stat(input.entry).pipe(
        Effect.mapError((cause) => new Error(cause.message)),
      );
      const manifest = yield* (info.type === "Directory"
        ? planProject(input.entry, { resolveDir: yield* resolveDir(path) }).pipe(
            Effect.map((project) => project.manifest),
            Effect.mapError((error) => new Error(error.message)),
          )
        : plan(input.entry, { resolveDir: yield* resolveDir(path) }).pipe(
            Effect.mapError((error) => new Error(error.message)),
          ));

      const diffAgainst = valueOf(input.diff);
      if (diffAgainst === undefined) {
        yield* printJson(manifest);
        return;
      }
      const previous = yield* readManifest(diffAgainst);
      yield* printJson(diff(previous, manifest));
    }),
);

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

const runCommand = Command.make(
  "run",
  {
    entry: Argument.String("entry").pipe(Argument.withDescription("Script entry or project directory")),
    param: Flag.String("param").pipe(
      Flag.withMetavar("key=value"),
      Flag.withDescription("Set a script param (repeatable)"),
      Flag.atMost(100),
    ),
    connection: ConnectionFlags.connection,
    connectionSecret: ConnectionFlags.connectionSecret,
    connectionMode: Flag.String("connection-mode").pipe(
      Flag.withMetavar("integration/slot=auto|local|cloud"),
      Flag.withDescription("Connection mode (repeatable)"),
      Flag.atMost(100),
    ),
    cloud: Flag.String("cloud").pipe(
      Flag.withDescription("Ballast cloud URL"),
      Flag.optional,
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const options = yield* attempt(() => {
        const connectionOptions = ConnectionOptionsFor(input);
        const connectionModes = new Map<string, ConnectionMode>();
        for (const value of input.connectionMode) {
          const parsed = parseConnectionMode(value);
          connectionModes.set(parsed.key, parsed.mode);
        }
        return {
          ...connectionOptions,
          params: assignments(input.param, "--param"),
          connectionModes,
          cloudUrl: valueOf(input.cloud),
        };
      });
      const entry = yield* entryFor(input.entry);
      yield* runScript({ ...options, entry });
    }),
);

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

const authConnection = Command.make(
  "connection",
  {
    integration: Argument.String("integration").pipe(
      Argument.withDescription("Integration kind"),
    ),
    slot: Argument.String("slot").pipe(Argument.withDescription("Connection slot")),
    entry: Flag.String("entry").pipe(
      Flag.withDescription("Script entry to read scopes from"),
      Flag.optional,
    ),
    scopes: Flag.String("scopes").pipe(
      Flag.withDescription("Comma-separated scopes"),
      Flag.optional,
    ),
    mode: Flag.Literals("mode", ["auto", "local-app", "cloud"]).pipe(
      Flag.withDescription("Connection mode"),
      Flag.optional,
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Open the authorization page in the browser"),
      Flag.withDefault(true),
    ),
    device: Flag.Boolean("device").pipe(
      Flag.withDescription("Force the device-code authorization flow"),
      Flag.withDefault(false),
    ),
    connection: ConnectionFlags.connection,
    connectionSecret: ConnectionFlags.connectionSecret,
  },
  (input) =>
    Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = yield* readEnvironment([
        "BALLAST_DATA_DIR",
        "XDG_DATA_HOME",
        "LOCALAPPDATA",
        "HOME",
      ]);
      const dataDir = resolveDataDir(path, env);
      const scope = yield* Scope.Scope;
      const cloudHost = yield* makeCliCloudHost(dataDir, undefined, scope);
      const platform = yield* Effect.context<
        | ChildProcessSpawner
        | SecureRandom.SecureRandom
        | FileSystem.FileSystem
        | Path.Path
        | Stdio.Stdio
      >();
      const managerContext = yield* ConnectionManagerLive({
        dataDir,
        publishInbound: () => Effect.void,
        log: (entry) => Effect.sync(() => console.log("[" + entry.source + "] " + entry.message)),
        cloud: cloudHost,
      }).pipe(
        Layer.provide(Layer.succeedContext(platform)),
        Layer.buildWithScope(scope),
      );
      const manager = Context.get(managerContext, ConnectionManager);
      const id = input.integration + "/" + input.slot;
      const descriptor = manager
        .integrations()
        .find((entry) => entry.integration === input.integration);
      if (descriptor === undefined) {
        return yield* Effect.fail(
          new Error(
            `Unknown integration "${input.integration}". Available: ${manager
              .integrations()
              .map((entry) => entry.integration)
              .join(", ")}`,
          ),
        );
      }
      const primary =
        descriptor.fields.find((field) => field.required)?.key ?? descriptor.fields[0]?.key;
      const secretField = descriptor.fields.find((field) => field.kind === "secret")?.key;
      const options = ConnectionOptionsFor(input);
      for (const [key, value] of options.connections) {
        if (primary === undefined) break;
        yield* manager.configure({
          connectionId: key,
          values: [{ key: primary, value }],
        });
      }
      for (const [key, secret] of options.secrets) {
        if (secretField === undefined) break;
        yield* manager.configure({
          connectionId: key,
          values: [{ key: secretField, value: secret }],
        });
      }
      const manifestScopes =
        valueOf(input.entry) === undefined
          ? []
          : yield* plan(valueOf(input.entry) as string, {
              resolveDir: yield* resolveDir(path),
            }).pipe(
              Effect.mapError((error) => new Error(error.message)),
              Effect.map((manifest) => scopesFor(manifest, input.integration, input.slot)),
            );
      const scopes = [
        ...new Set([
          ...manifestScopes,
          ...(valueOf(input.scopes) ?? "")
            .split(/[,\s]+/)
            .filter((scope) => scope.length > 0),
        ]),
      ];
      const requestedMode = valueOf(input.mode);
      const authorized = yield* manager.startAuth({
        connectionId: id,
        scopes,
        device: input.device,
        ...(requestedMode === undefined ? {} : { mode: requestedMode }),
      });
      if (authorized._tag === "browser") {
        console.log("Open " + authorized.url + " to authorize " + id);
        if (input.open) yield* defaultOpenUrl(authorized.url);
      } else if (authorized._tag === "device-code") {
        console.log("Open " + authorized.verificationUrl + " and enter " + authorized.userCode);
        if (input.open) yield* defaultOpenUrl(authorized.verificationUrl);
      } else {
        console.log(authorized.message);
        return;
      }
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        const summary = yield* manager.summary(id);
        if (summary?.account !== undefined) {
          console.log("authorized as " + summary.account.login + " (" + summary.account.id + ")");
          return;
        }
        if (summary?.status === "error") {
          return yield* Effect.fail(
            new Error(summary.lastError ?? "Authorization failed"),
          );
        }
        yield* Effect.sleep("1 second");
      }
      return yield* Effect.fail(new Error("Authorization did not complete in time"));
    }),
    ),
);

const auth = Command.make("auth", {}).pipe(
  Command.withDescription("Authenticate integrations"),
  Command.withSubcommands([authConnection]),
);

// ---------------------------------------------------------------------------
// upgrade
// ---------------------------------------------------------------------------

const upgradeCommand = Command.make(
  "upgrade",
  {
    channel: Flag.Literals("channel", RELEASE_CHANNELS).pipe(
      Flag.withDescription("Release channel to install"),
      Flag.optional,
    ),
    release: Flag.String("release").pipe(
      Flag.withDescription("Release service URL"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Reinstall even when this version is already current"),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const moduleDirectory = yield* path
        .fromFileUrl(new URL(".", import.meta.url))
        .pipe(Effect.orDie);
      const currentVersion = yield* resolveServiceVersion();
      const result = yield* upgradeRelease({
        currentVersion,
        moduleDirectory,
        ...(valueOf(input.channel) === undefined ? {} : { channel: valueOf(input.channel) }),
        ...(valueOf(input.release) === undefined ? {} : { origin: valueOf(input.release) }),
        force: input.force,
      });
      if (!result.changed) {
        console.log(`Ballast ${result.to} is already installed (${result.channel} channel)`);
        return;
      }
      console.log(`upgraded Ballast ${result.from} -> ${result.to} (${result.channel} channel)`);
      const stopped = yield* stopService().pipe(Effect.catchCause(() => Effect.succeed(undefined)));
      if (stopped !== undefined) {
        console.log(
          `stopped the running service (pid ${stopped.pid}); it starts the new version on the next command`,
        );
      }
    }),
).pipe(Command.withAlias("update"));

// ---------------------------------------------------------------------------
// pair
// ---------------------------------------------------------------------------

const pair = Command.make(
  "pair",
  {
    cloud: Flag.String("cloud").pipe(Flag.withDescription("Ballast cloud URL"), Flag.optional),
    machineName: Flag.String("machine-name").pipe(
      Flag.withDescription("Machine name shown in the cloud"),
      Flag.optional,
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Open the pairing page in the browser"),
      Flag.withDefault(true),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const cloud = valueOf(input.cloud);
      const machineName = valueOf(input.machineName) ?? hostname();
      // Only affects a service this command starts; an already running service
      // keeps the URL it was launched with.
      if (cloud !== undefined && cloud !== "") process.env.BALLAST_CLOUD_URL = cloud;
      const started = yield* useService((client) => client.BeginCloudLogin({ machineName }));
      console.log(
        "Open " +
          started.verificationUri +
          " and enter " +
          started.userCode +
          ", or open " +
          (started.verificationUriComplete ?? started.verificationUri),
      );
      if (input.open) yield* defaultOpenUrl(started.verificationUriComplete ?? started.verificationUri);
      while (Date.now() < started.expiresAt) {
        yield* Effect.sleep("1 second");
        const status = yield* useService((client) => client.GetCloudStatus());
        if (status.state === "signed-in") {
          console.log(
            "signed in machine " +
              (status.machine?.id ?? "") +
              " as @" +
              (status.account?.login ?? "unknown") +
              " (" +
              (status.account?.displayName ?? "") +
              ")",
          );
          return;
        }
        if (status.state === "error" && status.error !== undefined) {
          return yield* Effect.fail(new Error(status.error));
        }
      }
      return yield* Effect.fail(new Error("The sign-in expired; run ballast pair again"));
    }),
);

// ---------------------------------------------------------------------------
// root
// ---------------------------------------------------------------------------

export const Commands = Command.make("ballast").pipe(
  Command.withDescription("Ballast command line interface"),
  Command.withSubcommands([
    serve,
    mcp,
    status,
    projects,
    dependencies,
    connections,
    cloud,
    shares,
    service,
    planCommand,
    runCommand,
    auth,
    upgradeCommand,
    pair,
  ]),
);
