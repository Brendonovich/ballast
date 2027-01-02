import net from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { NodePath } from "@effect/platform-node";
import {
  Cause,
  Effect,
  Formatter,
  Logger,
  References,
} from "effect";
import {
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  describeConfigMigration,
  filterPackages,
  migrateConfig,
  planScript,
  preflightScript,
  runScript,
  type CredentialAuthorizationInfo,
  type ExistingCredentialAuthorization,
  type RunObserver,
} from "@ballast/core";
import { makeCredentialOAuthHost } from "../packages/cli/src/oauth/index.ts";
import { checkProjectDependencies } from "../packages/cli/src/dependencies.ts";
import { discoverPackages } from "../packages/cli/src/packages.ts";
import {
  bundleArtifacts,
  makeFileStoreHost,
  startArtifactGateway,
  type ArtifactGateway,
} from "../packages/cli/src/artifacts/index.ts";

type Command = "plan" | "preflight" | "schema" | "run" | "check" | "inspect";

const [portArg, commandArg, scriptArg, configArg = "", interactiveArg = "0"] = process.argv.slice(2);
if (portArg === undefined || commandArg === undefined || scriptArg === undefined) {
  process.stderr.write("usage: runner <port> <command> <script> [config] [interactive]\n");
  process.exit(2);
}
const port = Number(portArg);
const command = commandArg as Command;
const interactive = interactiveArg === "1";

let socket: net.Socket | undefined;
let resolveCredentialPrompt: ((confirmed: boolean) => void) | undefined;
let resolveExistingChoice: ((choice: "existing" | "reauth" | "cancel") => void) | undefined;
let incoming = "";
const outbox: string[] = [];
const send = (message: unknown): void => {
  const line = JSON.stringify(message) + "\n";
  if (socket !== undefined) {
    socket.write(line);
  } else {
    outbox.push(line);
  }
};

const connect = (): Promise<net.Socket> =>
  new Promise((resolvePromise, reject) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setEncoding("utf8");
    s.once("connect", () => {
      socket = s;
      for (const line of outbox) s.write(line);
      outbox.length = 0;
      resolvePromise(s);
    });
    s.once("error", reject);
    s.on("close", () => {
      process.exit(0);
    });
    s.on("data", (chunk: string) => {
      incoming += chunk;
      while (true) {
        const newline = incoming.indexOf("\n");
        if (newline < 0) break;
        const line = incoming.slice(0, newline);
        incoming = incoming.slice(newline + 1);
        if (line.trim().length === 0) continue;
        try {
          const message = JSON.parse(line) as {
            type?: string;
            confirmed?: boolean;
            choice?: "existing" | "reauth" | "cancel";
          };
          if (message.type === "credentialConfirmation") {
            const resolve = resolveCredentialPrompt;
            resolveCredentialPrompt = undefined;
            resolve?.(message.confirmed !== false);
          } else if (message.type === "credentialExistingChoice") {
            const resolve = resolveExistingChoice;
            resolveExistingChoice = undefined;
            if (message.choice === "existing" || message.choice === "reauth" || message.choice === "cancel") {
              resolve?.(message.choice);
            }
          }
        } catch {
          // Ignore malformed host messages.
        }
      }
    });
  });

const finish = (message?: unknown): void => {
  if (message !== undefined) send(message);
  if (socket !== undefined) {
    socket.end();
    socket.once("finish", () => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  } else {
    process.exit(0);
  }
};

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    if (error.message.length > 0) return error.message;
    const cause = (error as { readonly cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.length > 0) return cause.message;
    return String(error);
  }
  if (typeof error === "object" && error !== null) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(error);
};

const loadEnvForConfig = (configPath: string): void => {
  const envPath = join(dirname(configPath), ".env");
  if (!existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    throw new Error(
      `Could not load ${envPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const confirmCredentialAuthorization = (
  info: CredentialAuthorizationInfo,
): Effect.Effect<void, Error> => {
  if (socket === undefined) return Effect.void;
  return Effect.callback((resume) => {
    const resolver = (confirmed: boolean) => {
      if (resolveCredentialPrompt === resolver) resolveCredentialPrompt = undefined;
      if (confirmed) resume(Effect.void);
      else resume(Effect.fail(new Error("Credential authorization cancelled")));
    };
    resolveCredentialPrompt = resolver;
    send({
      type: "credentialPrompt",
      id: info.id,
      oauth: info.oauth,
      resources: [...info.resourceIds],
    });
    return Effect.sync(() => {
      if (resolveCredentialPrompt === resolver) resolveCredentialPrompt = undefined;
    });
  });
};

const chooseExistingAuthorization = (
  info: ExistingCredentialAuthorization,
): Effect.Effect<boolean, Error> => {
  if (!(interactive && command === "preflight")) return Effect.succeed(true);
  if (socket === undefined) return Effect.succeed(true);
  return Effect.callback((resume) => {
    const resolver = (choice: "existing" | "reauth" | "cancel") => {
      if (resolveExistingChoice === resolver) resolveExistingChoice = undefined;
      if (choice === "existing") resume(Effect.succeed(true));
      else if (choice === "reauth") resume(Effect.succeed(false));
      else resume(Effect.fail(new Error("Credential authorization cancelled")));
    };
    resolveExistingChoice = resolver;
    send({
      type: "credentialExisting",
      id: info.id,
      oauth: info.oauth,
      account: info.description,
    });
    return Effect.sync(() => {
      if (resolveExistingChoice === resolver) resolveExistingChoice = undefined;
    });
  });
};

const loadCredentialDefinitions = async (scriptPath?: string) =>
  (await discoverPackages(scriptPath === undefined ? {} : { scriptPath })).credentials;

const resolveConfigPath = (scriptPath: string, rawConfig: string): string =>
  rawConfig.length > 0
    ? resolve(rawConfig)
    : join(dirname(resolve(scriptPath)), "ballast.config.json");

const readConfigJson = (configPath: string): unknown => {
  const text = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(text) as unknown;
  const migration = migrateConfig(parsed);
  if (migration.changed) {
    writeFileSync(configPath, JSON.stringify(migration.config, null, 2) + "\n");
    process.stderr.write(
      `Migrated ${configPath}: ${describeConfigMigration(migration)}\n`,
    );
  }
  return migration.config;
};

let activeGateway: ArtifactGateway | undefined;

const artifactLogLevel = (
  level: string,
): "debug" | "info" | "warning" | "error" => {
  switch (level) {
    case "DEBUG":
      return "debug";
    case "WARN":
    case "WARNING":
      return "warning";
    case "ERROR":
    case "FATAL":
      return "error";
    default:
      return "info";
  }
};

const logger = Logger.make<unknown, void>((options) => {
  const annotations = options.fiber.getRef(References.CurrentLogAnnotations) as Record<string, unknown>;
  const resource = annotations[ballastResourceAnnotation];
  const subscription = annotations[ballastSubscriptionAnnotation];
  const level = String(options.logLevel).toUpperCase();
  const messages = Array.isArray(options.message) ? options.message : [options.message];
  const parts = messages.map((message) =>
    typeof message === "string" ? message : Formatter.format(message, { space: 2 }),
  );
  let text = parts.join(" ");
  let cause: string | undefined;
  if (options.cause.reasons.length > 0) {
    cause = Cause.pretty(options.cause);
    text = text.length > 0 ? text + "\n" + cause : cause;
  }
  activeGateway?.recordLog({
    level: artifactLogLevel(level),
    message: text,
    ...(typeof resource === "string" ? { unitName: resource } : {}),
    ...(typeof subscription === "string" ? { unitName: subscription } : {}),
  });
  send({
    type: "log",
    level,
    message: text,
    resource: typeof resource === "string" ? resource : null,
    subscription: typeof subscription === "string" ? subscription : null,
  });
});

const observer: RunObserver = {
  artifactsDeclared: (declared) => {
    send({
      type: "artifacts",
      artifacts: declared.map((item) => ({
        name: item.name,
        title: item.title ?? null,
        description: item.description ?? null,
        url: item.url ?? null,
        transparent: item.transparent === true,
      })),
    });
  },
  artifactRequest: (request) => {
    send({
      type: "artifactRequest",
      artifact: request.artifact ?? null,
      channel: request.channel,
      procedure: request.procedure,
      payload: request.payload ?? null,
    });
  },
  resourcesDeclared: (declared) => {
    send({
      type: "resources",
      resources: declared.map((item) => ({ id: item.id, kind: item.kind })),
    });
  },
  subscriptionsDeclared: (declared) => {
    send({
      type: "subscriptions",
      subscriptions: declared.map((item) => ({
        id: item.id,
        display: item.display ?? null,
        type: item.type ?? null,
      })),
    });
  },
  resourceChanged: (id, status, error) => {
    send({ type: "resourceStatus", id, status, error: error ?? null });
  },
  subscriptionChanged: (id, status, error) => {
    send({ type: "subscriptionStatus", id, status, error: error ?? null });
  },
  subscriptionEvent: (id, event) => {
    activeGateway?.recordEvent({
      event: id,
      unitName: id,
      payload: event ?? null,
    });
    send({ type: "subscriptionEvent", id, event: event ?? null });
  },
  webSocketsDeclared: (declared) => {
    send({
      type: "webSockets",
      webSockets: declared.map((item) => ({
        id: item.id,
        url: item.url,
        protocols: item.protocols ?? null,
      })),
    });
  },
  webSocketChanged: (id, status, detail) => {
    send({ type: "webSocketStatus", id, status, error: detail ?? null });
  },
  webSocketMessage: (id, message) => {
    send({ type: "webSocketMessage", id, message });
  },
  serverListening: (id, address) => {
    send({ type: "serverListening", id, address });
  },
  serverClientConnected: (id, client) => {
    send({ type: "serverClientConnected", id, client });
  },
  serverClientDisconnected: (id, clientId) => {
    send({ type: "serverClientDisconnected", id, clientId });
  },
  serverMessage: (id, message) => {
    send({ type: "serverMessage", id, message });
  },
};

const main = async (): Promise<void> => {
  await connect();

  if (command === "inspect") {
    const query = scriptArg.length > 0 ? scriptArg : undefined;
    const discovered = await discoverPackages();
    const matched = filterPackages(
      discovered.packages.map((pkg) => pkg.info),
      query,
    );
    if (matched.length === 0) {
      finish({ type: "error", message: `Unknown package "${query ?? ""}"` });
      return;
    }
    finish({ type: "inspect", packages: matched });
    return;
  }

  if (command === "plan") {
    checkProjectDependencies(scriptArg);
    const credentials = await loadCredentialDefinitions(scriptArg);
    const manifest = await Effect.runPromise(
      planScript(scriptArg, [], { credentials }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    finish({ type: "plan", manifest });
    return;
  }

  if (command === "preflight") {
    checkProjectDependencies(scriptArg);
    const configPath = resolveConfigPath(scriptArg, configArg);
    loadEnvForConfig(configPath);
    const parsed = readConfigJson(configPath);
    const credentials = await loadCredentialDefinitions(scriptArg);
    const oauthHost = makeCredentialOAuthHost({ chooseExistingAuthorization });
    const report = await Effect.runPromise(
      preflightScript(scriptArg, [], parsed, {
        credentials,
        oauthHost,
        confirmCredentialAuthorization,
        onCredentialStarted: (info) =>
          Effect.sync(() => {
            send({ type: "credentialStarted", id: info.id, oauth: info.oauth });
          }),
        onCredentialResult: (result) =>
          Effect.sync(() => {
            send({
              type: "credentialFinished",
              id: result.id,
              oauth: result.oauth,
              ok: result.ok,
              ...(result.error === undefined ? {} : { error: result.error }),
            });
          }),
      }).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provide(NodePath.layer),
      ),
    );
    finish({
      type: "preflight",
      credentials: report.credentials,
      resources: report.resources,
    });
    return;
  }

  if (command === "schema") {
    checkProjectDependencies(scriptArg);
    const configPath = resolveConfigPath(scriptArg, configArg);
    const credentials = await loadCredentialDefinitions(scriptArg);
    const manifest = await Effect.runPromise(
      planScript(scriptArg, [], { credentials }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    const schemaPath = join(
      dirname(configPath),
      ".ballast",
      basename(configPath, extname(configPath)) + ".schema.json",
    );
    mkdirSync(dirname(schemaPath), { recursive: true });
    writeFileSync(schemaPath, JSON.stringify(manifest.configSchema, null, 2) + "\n");
    let current: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      const parsed = readConfigJson(configPath);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Config file must contain a JSON object keyed by resource id");
      }
      current = parsed as Record<string, unknown>;
    }
    const rel = relative(dirname(configPath), schemaPath).replaceAll("\\", "/");
    const schemaRef =
      rel === "." || rel.startsWith("./") || rel.startsWith("../") ? rel : "./" + rel;
    const next = Object.fromEntries([
      ["$schema", schemaRef],
      ...Object.entries(current).filter(([key]) => key !== "$schema"),
    ]);
    writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n");
    finish({ type: "schema", schemaPath, configPath });
    return;
  }

  if (command === "run") {
    const configPath = resolveConfigPath(scriptArg, configArg);
    loadEnvForConfig(configPath);
    const parsed = readConfigJson(configPath);
    const scriptPath = resolve(scriptArg);
    const projectRoot = dirname(scriptPath);
    const projectName = basename(projectRoot);
    const entry = relative(projectRoot, scriptPath).split("\\").join("/");
    let gateway: ArtifactGateway | undefined;
    let channel: MessageChannel | undefined;
    try {
      checkProjectDependencies(scriptArg);
      const credentials = await loadCredentialDefinitions(scriptArg);
      const manifest = await Effect.runPromise(
        planScript(scriptArg, [], { credentials }).pipe(
          Effect.provide(NodePath.layer),
        ),
      );
      const artifacts = manifest.artifacts ?? [];
      if (artifacts.length > 0) {
        await bundleArtifacts(projectRoot, artifacts, projectRoot);
        channel = new MessageChannel();
        gateway = await startArtifactGateway({
          projectRoot,
          projectName,
          entry,
          manifest,
          apiPort: channel.port1,
          onRequest: (request) => observer.artifactRequest?.(request),
        });
        activeGateway = gateway;
      }
      await Effect.runPromise(
        runScript(scriptArg, [], parsed, {
          observer,
          credentials,
          oauthHost: makeCredentialOAuthHost({ chooseExistingAuthorization }),
          ...(gateway === undefined ? {} : { artifactHost: gateway.host }),
          ...(channel === undefined ? {} : { artifactPort: channel.port2 }),
          storeHost: makeFileStoreHost(projectRoot),
          ...(interactive ? {} : { confirmCredentialAuthorization }),
        }).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provide(NodePath.layer),
        ),
      );
      if (interactive) {
        send({ type: "done" });
      } else {
        await gateway?.close();
        activeGateway = undefined;
        gateway = undefined;
        finish({ type: "done" });
      }
    } catch (error) {
      const message = errorMessage(error);
      if (interactive) {
        send({ type: "error", message });
      } else {
        await gateway?.close().catch(() => {});
        activeGateway = undefined;
        gateway = undefined;
        finish({ type: "error", message });
      }
    } finally {
      activeGateway = undefined;
      if (gateway !== undefined) await gateway.close().catch(() => {});
      channel?.port2.close();
    }
    return;
  }

  finish({ type: "error", message: `Unsupported command "${commandArg}"` });
};

main().catch((error) => {
  finish({ type: "error", message: errorMessage(error) });
});