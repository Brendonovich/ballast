import net from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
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
  corePackage,
  filterPackages,
  planScript,
  preflightScript,
  runScript,
  type ResourceDefinition,
  type RunObserver,
} from "@ballast/core";
import { obsPackage, obsResources } from "@ballast/obs";
import { twitchPackage, twitchResources } from "@ballast/twitch";

type Command = "plan" | "preflight" | "schema" | "run" | "check" | "inspect";

const packages = [corePackage, obsPackage, twitchPackage];

const [portArg, commandArg, scriptArg, configArg = "", interactiveArg = "0"] = process.argv.slice(2);
if (portArg === undefined || commandArg === undefined || scriptArg === undefined) {
  process.stderr.write("usage: runner <port> <command> <script> [config] [interactive]\n");
  process.exit(2);
}
const port = Number(portArg);
const command = commandArg as Command;
const interactive = interactiveArg === "1";

let socket: net.Socket | undefined;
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
    s.on("data", () => {
      // Commands from the host are currently advisory; closing the socket stops the worker.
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

const resolveConfigPath = (scriptPath: string, rawConfig: string): string =>
  rawConfig.length > 0
    ? resolve(rawConfig)
    : join(dirname(resolve(scriptPath)), "ballast.config.json");

const readConfigJson = (configPath: string): unknown => {
  const text = readFileSync(configPath, "utf8");
  return JSON.parse(text);
};

const resources = [...obsResources, ...twitchResources] as unknown as ReadonlyArray<
  ResourceDefinition<any, any>
>;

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
  send({
    type: "log",
    level,
    message: text,
    resource: typeof resource === "string" ? resource : null,
    subscription: typeof subscription === "string" ? subscription : null,
  });
});

const observer: RunObserver = {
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
    send({ type: "subscriptionEvent", id, event: event ?? null });
  },
};

const main = async (): Promise<void> => {
  await connect();

  if (command === "inspect") {
    const query = scriptArg.length > 0 ? scriptArg : undefined;
    const matched = filterPackages(packages, query);
    if (matched.length === 0) {
      finish({ type: "error", message: `Unknown package "${query ?? ""}"` });
      return;
    }
    finish({ type: "inspect", packages: matched });
    return;
  }

  if (command === "plan") {
    const manifest = await Effect.runPromise(
      planScript(scriptArg, resources).pipe(Effect.provide(NodePath.layer)),
    );
    finish({ type: "plan", manifest });
    return;
  }

  if (command === "preflight") {
    const configPath = resolveConfigPath(scriptArg, configArg);
    loadEnvForConfig(configPath);
    const parsed = readConfigJson(configPath);
    const results = await Effect.runPromise(
      preflightScript(scriptArg, resources, parsed).pipe(Effect.provide(NodePath.layer)),
    );
    finish({ type: "preflight", results });
    return;
  }

  if (command === "schema") {
    const configPath = resolveConfigPath(scriptArg, configArg);
    const manifest = await Effect.runPromise(
      planScript(scriptArg, resources).pipe(Effect.provide(NodePath.layer)),
    );
    const schemaPath = join(
      dirname(configPath),
      basename(configPath, extname(configPath)) + ".schema.json",
    );
    writeFileSync(schemaPath, JSON.stringify(manifest.configSchema, null, 2) + "\n");
    let current: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      const parsed = readConfigJson(configPath);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Config file must contain a JSON object keyed by resource id");
      }
      current = parsed as Record<string, unknown>;
    }
    const rel = relative(dirname(configPath), schemaPath);
    const schemaRef = rel.startsWith(".") ? rel : "./" + rel;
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
    try {
      await Effect.runPromise(
        runScript(scriptArg, resources, parsed, { observer }).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.provide(NodePath.layer),
        ),
      );
      if (interactive) {
        send({ type: "done" });
      } else {
        finish({ type: "done" });
      }
    } catch (error) {
      const message = errorMessage(error);
      if (interactive) {
        send({ type: "error", message });
      } else {
        finish({ type: "error", message });
      }
    }
    return;
  }

  finish({ type: "error", message: `Unsupported command "${commandArg}"` });
};

main().catch((error) => {
  finish({ type: "error", message: errorMessage(error) });
});