import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as Terminal from "effect/Terminal";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { diff, plan } from "@ballast/planner";
import type { ManifestDiff } from "@ballast/planner";
import {
  makeTimerScheduler,
} from "@ballast/core";
import type { ConnectionRequestError } from "@ballast/core";
import type { Manifest, ParamManifest, ParamOptionSource, TimerManifest } from "@ballast/core";
import { ConnectionManager, ConnectionManagerLive } from "./service/connections.ts";
import type { ConnectionMode } from "@ballast/agent-protocol";
import { resolveDataDir } from "@ballast/cloud-client";
import { makeCliCloudHost } from "./cloud-host.ts";
import { AgentEventBus } from "./event-bus.ts";
import { bundleScript } from "./bundle.ts";
import type { ConnectionOptions } from "./connection-config.ts";
import { startRuntimeSession } from "./runtime-session.ts";
import type { RuntimeSession, RuntimeSettings } from "./runtime-session.ts";
import { startRunDatabases } from "./service/database.ts";
import type { RunDatabases } from "./service/database.ts";
import { readEnvironment } from "./service/config.ts";

export interface RunOptions extends ConnectionOptions {
  readonly entry: string;
  readonly params: ReadonlyMap<string, string>;
  readonly connectionModes: ReadonlyMap<string, ConnectionMode>;
  readonly cloudUrl: string | undefined;
}

type RequestHandler = (
  integration: string,
  request: string,
  slot: string,
  input: unknown,
) => Effect.Effect<unknown, ConnectionRequestError>;

type RunParamValue = string | number | boolean | ReadonlyArray<string>;

export class RuntimeParamStore implements RuntimeSettings {
  private readonly values: Map<string, RunParamValue>;

  constructor(values: Map<string, RunParamValue>) {
    this.values = values;
  }

  get(key: string): RunParamValue | undefined {
    return this.values.get(key);
  }

  snapshot(): Readonly<Record<string, RunParamValue>> {
    return Object.fromEntries(this.values);
  }
}

const resolveDir = (path: Path.Path): Effect.Effect<string> =>
  path.fromFileUrl(new URL(".", import.meta.url)).pipe(Effect.orDie);

const readEntry = (
  entry: string,
): Effect.Effect<string, Error, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(entry).pipe(
      Effect.mapError((cause) => new Error(`Could not read ${entry}: ${cause.message}`)),
    );
  });

const coerceParam = (param: ParamManifest, raw: string): RunParamValue => {
  switch (param.type) {
    case "string":
      return raw;
    case "enum":
      return raw;
    case "strings":
      return raw.split(",").map((value) => value.trim()).filter((value) => value !== "");
    case "number": {
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new Error(`Param "${param.key}" expects a number, got "${raw}"`);
      }
      return value;
    }
    case "boolean": {
      const normalized = raw.toLowerCase();
      if (["true", "1", "yes", "on"].includes(normalized)) return true;
      if (["false", "0", "no", "off"].includes(normalized)) return false;
      throw new Error(`Param "${param.key}" expects true or false, got "${raw}"`);
    }
  }
};

const paramMap = (manifest: Manifest): Map<string, ParamManifest> =>
  new Map(manifest.params.map((param) => [param.key, param]));

export type ParamOptionResolver = (
  source: ParamOptionSource,
) => Effect.Effect<ReadonlyArray<string>, Error>;

const optionSourceKey = (source: ParamOptionSource): string =>
  `${source.integration}/${source.slot}/${source.source}`;

const validateOptions = (
  declared: ReadonlyMap<string, ParamManifest>,
  values: ReadonlyMap<string, RunParamValue>,
  resolveOptions: ParamOptionResolver,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const resolved = new Map<string, ReadonlyArray<string>>();

    for (const [key, value] of values) {
      const param = declared.get(key);
      if (param === undefined || param.options === undefined) continue;

      const source = param.options;
      const cacheKey = optionSourceKey(source);
      let available = resolved.get(cacheKey);
      if (available === undefined) {
        available = yield* resolveOptions(source).pipe(
          Effect.mapError(
            (error) =>
              new Error(
                `Could not resolve options for param "${key}" (${cacheKey}): ${error.message}`,
              ),
          ),
        );
        resolved.set(cacheKey, available);
      }

      const selected = Array.isArray(value) ? value : [String(value)];
      const rejected = selected.filter((entry) => !available.includes(entry));
      if (rejected.length > 0) {
        const shown = Array.isArray(value) ? rejected.join(", ") : String(value);
        return yield* Effect.fail(
          new Error(
            `Param "${key}" value "${shown}" is not available from ${cacheKey}. Available: ${
              available.length === 0 ? "(none)" : available.join(", ")
            }`,
          ),
        );
      }
    }
  });

/**
 * Validate CLI params against the initial manifest. Unknown keys and required
 * params without a value are errors; dynamic options are resolved and checked
 * when a resolver is provided.
 */
export const parseParamValues = (
  manifest: Manifest,
  inputs: ReadonlyMap<string, string>,
  resolveOptions?: ParamOptionResolver,
): Effect.Effect<Map<string, RunParamValue>, Error> =>
  Effect.gen(function* () {
    const declared = paramMap(manifest);
    const values = new Map<string, RunParamValue>();

    for (const [key, raw] of inputs) {
      const param = declared.get(key);
      if (param === undefined) {
        const keys = [...declared.keys()].sort();
        return yield* Effect.fail(
          new Error(
            `Unknown param "${key}". Declared params: ${keys.length === 0 ? "(none)" : keys.join(", ")}`,
          ),
        );
      }
      const value = yield* Effect.try({
        try: () => coerceParam(param, raw),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      values.set(key, value);
    }

    for (const param of manifest.params) {
      if (param.default === undefined && !values.has(param.key)) {
        return yield* Effect.fail(
          new Error(
            `Missing required param "${param.key}"; provide --param ${param.key}=<value>`,
          ),
        );
      }
    }

    if (resolveOptions !== undefined) {
      yield* validateOptions(declared, values, resolveOptions);
    }

    return values;
  });

/**
 * Build values for a new manifest generation. Params removed from the manifest
 * are dropped; new params fall back to the script's defaults.
 */
const refreshParamValues = (
  manifest: Manifest,
  inputs: ReadonlyMap<string, string>,
  resolveOptions?: ParamOptionResolver,
): Effect.Effect<Map<string, RunParamValue>, Error> => {
  const declared = paramMap(manifest);
  const kept = new Map([...inputs].filter(([key]) => declared.has(key)));
  return parseParamValues(manifest, kept, resolveOptions);
};

const manifestEquals = (left: Manifest, right: Manifest): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const printDiff = (value: ManifestDiff): void => {
  console.log("[run] plan diff:");
  console.log(JSON.stringify(value, null, 2));
};

const askQuestion = (
  question: string,
): Effect.Effect<boolean, never, Terminal.Terminal> =>
  Effect.gen(function* () {
    const terminal = yield* Terminal.Terminal;
    yield* terminal.display(question).pipe(Effect.orDie);
    const answer = yield* terminal.readLine.pipe(
      Effect.catchIf(Terminal.isQuitError, () => Effect.succeed("")),
    );
    yield* terminal.display("\n").pipe(Effect.orDie);
    return answer.trim().toLowerCase().startsWith("y");
  });

const askConsent = (): Effect.Effect<boolean, never, Terminal.Terminal> =>
  askQuestion("Apply? [y/N] ");

interface AppliedState {
  readonly manifest: Manifest;
  readonly session: RuntimeSession;
  readonly content: string;
}

interface RunTimerHandlers {
  readonly registerTimer: (name: string) => Effect.Effect<void>;
  readonly scheduleTimer: (input: {
    readonly name: string;
    readonly key: string;
    readonly delayMs: number;
    readonly payload: import("effect/Schema").Json;
    readonly payloadFingerprint: string;
    readonly onStale: "drop" | "deliver";
    readonly maxAgeMs: number;
  }) => Effect.Effect<void, string>;
  readonly cancelTimer: (input: { readonly name: string; readonly key: string }) => Effect.Effect<void>;
}

const startWorker = (
  platform: Context.Context<
    | ChildProcessSpawner
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
    | Stdio.Stdio
    | Terminal.Terminal
  >,
  entry: string,
  generation: number,
  params: RuntimeParamStore,
  request: RequestHandler,
  timers: RunTimerHandlers,
  databases: RunDatabases,
) =>
  Effect.gen(function* () {
    const bundle = yield* Effect.provideContext(
      bundleScript(entry, generation),
      platform,
    ).pipe(Effect.mapError((error) => new Error(error.message)));
    console.log(
      `[run] bundled generation ${generation} (${bundle.bytes} bytes) -> ${bundle.path}`,
    );
    const session = yield* startRuntimeSession({
      bundlePath: bundle.path,
      generation,
      settings: params,
      request,
      ...timers,
      databaseExecute: databases.execute,
    });
    console.log(`[run] started worker generation ${generation}`);
    return session;
  });

const watchEntry = (
  entry: string,
  reload: () => Effect.Effect<void, Error, FileSystem.FileSystem | Terminal.Terminal>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.watch(entry).pipe(
      // Editors often emit more than one event for a save; coalesce them.
      Stream.debounce("150 millis"),
      Stream.runForEach(() => reload()),
      Effect.catch((error) => {
        console.error(`[run] could not watch ${entry}: ${error.message}`);
        return Effect.never;
      }),
    );
  });

/**
 * Run a script in a worker, watch its entry and hot-swap generations. Consent
 * is requested when the plan adds a scope or a connection slot.
 */
export const runScript = (options: RunOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const platform = yield* Effect.context<
        | ChildProcessSpawner
        | SecureRandom.SecureRandom
        | FileSystem.FileSystem
        | Path.Path
        | Scope.Scope
        | Stdio.Stdio
        | Terminal.Terminal
      >();
      const env = yield* readEnvironment([
        "CI",
        "BALLAST_CI",
        "BALLAST_DATA_DIR",
        "XDG_DATA_HOME",
        "LOCALAPPDATA",
        "HOME",
      ]);
      const entry = path.resolve(options.entry);
      const databases = yield* startRunDatabases(
        path.join(path.dirname(entry), ".ballast", "db"),
      );
      yield* Effect.addFinalizer(() => databases.close);
      const initialContent = yield* readEntry(entry);
      const bus = new AgentEventBus();
      const runScope = yield* Scope.Scope;
      const dataDir = resolveDataDir(path, env);
      const cloudHost = yield* makeCliCloudHost(dataDir, options.cloudUrl, runScope);
      const managerContext = yield* ConnectionManagerLive({
        dataDir,
        publishInbound: (event) =>
          Effect.sync(() => {
            const key = event.key ?? event.integration + "/" + event.slot + "/" + event.topic;
            bus.publish(key, event.payload);
          }),
        log: (entry) => Effect.sync(() => console.log("[" + entry.source + "] " + entry.message)),
        cloud: cloudHost,
      }).pipe(
        Layer.provide(Layer.succeedContext(platform)),
        Layer.buildWithScope(runScope),
      );
      const manager = Context.get(managerContext, ConnectionManager);

      /** First required field, else the first field: the `--connection` target. */
      const primaryField = (integration: string): string | undefined => {
        const descriptor = manager
          .integrations()
          .find((entry) => entry.integration === integration);
        return (
          descriptor?.fields.find((field) => field.required)?.key ?? descriptor?.fields[0]?.key
        );
      };
      const secretField = (integration: string): string | undefined =>
        manager
          .integrations()
          .find((entry) => entry.integration === integration)
          ?.fields.find((field) => field.kind === "secret")?.key;

      const noteConfigError = (id: string, error: unknown): void => {
        console.error(`[run] could not configure ${id}: ${error instanceof Error ? error.message : String(error)}`);
      };
      for (const [id, value] of options.connections) {
        const integration = id.split("/")[0] ?? "";
        const field = primaryField(integration);
        if (field === undefined) {
          console.error(`[run] no connection field for ${id}`);
          continue;
        }
        yield* manager.configure({ connectionId: id, values: [{ key: field, value }] }).pipe(
          Effect.catch((error) => Effect.sync(() => noteConfigError(id, error))),
        );
      }
      for (const [id, secret] of options.secrets) {
        const integration = id.split("/")[0] ?? "";
        const field = secretField(integration);
        if (field === undefined) {
          console.error(`[run] no secret field for ${id}`);
          continue;
        }
        yield* manager.configure({ connectionId: id, values: [{ key: field, value: secret }] }).pipe(
          Effect.catch((error) => Effect.sync(() => noteConfigError(id, error))),
        );
      }
      for (const [id, mode] of options.connectionModes) {
        if (id === "") continue;
        yield* manager.configure({ connectionId: id, values: [], mode }).pipe(
          Effect.catch((error) => Effect.sync(() => noteConfigError(id, error))),
        );
      }
      const defaultMode = options.connectionModes.get("");
      const modesApplied = new Set<string>();

      const projectId = "run";
      const entryFor = (manifest: Manifest) => ({
        projectId,
        scriptId: "run",
        manifest,
        enabled: true,
      });
      // Bind each requirement to the record that actually exists for it:
      // a stored instance (conn_…) wins over the legacy integration/slot id,
      // otherwise subscriptions and scopes never resolve to a driver.
      const bindingsFor = (manifest: Manifest) =>
        Effect.gen(function* () {
          const summaries = yield* manager.summaries();
          const idFor = (integration: string, slot: string): string =>
            summaries.find((summary) => summary.integration === integration && summary.slot === slot)
              ?.id ?? integration + "/" + slot;
          return new Map([
            [
              projectId,
              new Map(
                manifest.connections.map((connection) => [
                  connection.integration + "/" + connection.slot,
                  idFor(connection.integration, connection.slot),
                ]),
              ),
            ],
          ]);
        });
      const reconcileFor = (manifest: Manifest) =>
        Effect.gen(function* () {
          if (defaultMode !== undefined) {
            for (const connection of manifest.connections) {
              const id = connection.integration + "/" + connection.slot;
              if (modesApplied.has(id)) continue;
              modesApplied.add(id);
              yield* manager.configure({ connectionId: id, values: [], mode: defaultMode }).pipe(
                Effect.catch((error) => Effect.sync(() => noteConfigError(id, error))),
              );
            }
          }
          const bindings = yield* bindingsFor(manifest);
          yield* manager.reconcile({
            running: [entryFor(manifest)],
            known: [entryFor(manifest)],
            bindings,
          });
        });
      const readyFor = (manifest: Manifest) =>
        manager.ready(
          manifest.connections.map((connection) => connection.integration + "/" + connection.slot),
        );

      const resolveOptionsFor =
        (_manifest: Manifest): ParamOptionResolver =>
        (source) =>
          manager
            .optionValues({
              integration: source.integration,
              slot: source.slot,
              source: source.source,
            })
            .pipe(Effect.mapError((error) => new Error(error.message)));

      const maybeReauthorize = (): Effect.Effect<void, never, Terminal.Terminal> =>
        Effect.gen(function* () {
          if (env["CI"] === "1") return;
          for (const summary of yield* manager.summaries()) {
            if (summary.status !== "reauth-required") continue;
            const approved = yield* askQuestion(
              `[${summary.id}] authorization is missing scopes: ${summary.scopes.missing.join(", ")}. Re-authorize now? [y/N] `,
            );
            if (!approved) continue;
            const auth = yield* manager.startAuth({ connectionId: summary.id }).pipe(
              Effect.catch((error) => {
                console.error(`[run] could not start authorization: ${error.message}`);
                return Effect.succeed(undefined);
              }),
            );
            if (auth === undefined) continue;
            if (auth._tag === "browser") {
              console.log(`[run] open ${auth.url} to authorize`);
            } else if (auth._tag === "device-code") {
              console.log(`[run] open ${auth.verificationUrl} and enter ${auth.userCode}`);
            } else {
              console.log(`[run] ${auth.message}`);
              continue;
            }
            yield* manager.ready([summary.id]).pipe(Effect.catch(() => Effect.void));
          }
        });

      const connectDeclared = (manifest: Manifest) =>
        Effect.gen(function* () {
          yield* reconcileFor(manifest);
          const result = yield* readyFor(manifest).pipe(Effect.exit);
          if (Exit.isFailure(result)) {
            // A missing grant is fatal, exactly as before: report the scopes
            // and stop rather than running a script that cannot work.
            const blocked = (yield* manager.summaries()).filter(
              (summary) => summary.status === "reauth-required",
            );
            if (blocked.length > 0) {
              yield* maybeReauthorize();
              const stillBlocked = (yield* manager.summaries()).filter(
                (summary) => summary.status === "reauth-required",
              );
              if (stillBlocked.length > 0) {
                const missing = [...new Set(stillBlocked.flatMap((summary) => summary.scopes.missing))];
                return yield* Effect.fail(new Error("missing scopes: " + missing.join(", ")));
              }
              return;
            }
            const failure = Cause.squash(result.cause);
            const message =
              failure instanceof Error
                ? failure.message
                : typeof failure === "object" && failure !== null && "message" in failure
                  ? String(failure.message)
                  : String(failure);
            console.error(`[run] ${message}`);
          }
        });

      const initialManifest = yield* plan(entry, {
        resolveDir: yield* resolveDir(path),
      }).pipe(
        Effect.mapError((error) => new Error(error.message)),
      );

      yield* connectDeclared(initialManifest);

      const initialValues = yield* parseParamValues(
        initialManifest,
        options.params,
        resolveOptionsFor(initialManifest),
      );

      const requestHandler: RequestHandler = (integration, request, slot, input) =>
        manager.request({ integration, slot, request, input });

      // In-process `ballast run` keeps timers in memory. The service uses the
      // persisted project store; here a Ctrl-C loses pending timers.
      let currentManifest: Manifest = initialManifest;
      let currentSession: RuntimeSession | undefined;
      const clock = yield* Effect.clockWith((value) => Effect.succeed(value));
      const timerScheduler = yield* makeTimerScheduler({
        clock,
        onFire: (fire) =>
          Effect.gen(function* () {
            const declaration = currentManifest.timers.find(
              (timer) => timer.name === fire.timer,
            );
            if (declaration === undefined) {
              console.error(
                `[run] timer "${fire.timer}" fired without a declaration; dropped`,
              );
              return;
            }
            if (currentSession === undefined) return;
            currentSession.deliverTimer({
              name: fire.timer,
              key: fire.key,
              payload: fire.payload,
              scheduledAt: fire.scheduledAt,
              dueAt: fire.dueAt,
              firedAt: fire.firedAt,
              lateByMs: fire.lateByMs,
            });
            console.log(
              `[run] timer "${fire.timer}" fired for ${fire.key} (late ${fire.lateByMs}ms)`,
            );
          }),
      });
      const timerHandlers = (manifest: Manifest): RunTimerHandlers => ({
        registerTimer: (name) =>
          manifest.timers.some((timer) => timer.name === name)
            ? Effect.void
            : Effect.die(
                new Error(`Timer "${name}" was registered without a declaration`),
              ),
        scheduleTimer: (input) => {
          const declaration: TimerManifest | undefined = manifest.timers.find(
            (timer) => timer.name === input.name,
          );
          if (declaration === undefined) {
            return Effect.fail(
              `Timer "${input.name}" is not declared by the running manifest`,
            );
          }
          if (input.payloadFingerprint !== declaration.payloadFingerprint) {
            return Effect.fail(
              `Timer "${input.name}" payload fingerprint does not match the running manifest`,
            );
          }
          if (
            input.onStale !== declaration.onStale ||
            input.maxAgeMs !== declaration.maxAgeMs
          ) {
            return Effect.fail(
              `Timer "${input.name}" policy does not match the running manifest`,
            );
          }
          return timerScheduler.schedule({
            scriptId: "run",
            timer: input.name,
            key: input.key,
            delayMs: input.delayMs,
            payload: input.payload,
            payloadFingerprint: input.payloadFingerprint,
            onStale: input.onStale,
            maxAgeMs: input.maxAgeMs,
          });
        },
        cancelTimer: (input) =>
          timerScheduler.cancel("run", input.name, input.key),
      });

      let applied: AppliedState = {
        manifest: initialManifest,
        session: yield* startWorker(
          platform,
          entry,
          0,
          new RuntimeParamStore(initialValues),
          requestHandler,
          timerHandlers(initialManifest),
          databases,
        ),
        content: initialContent,
      };
      currentSession = applied.session;
      let lastPlannedContent = initialContent;
      let generation = 1;
      bus.setActive(applied.session);

      yield* Effect.addFinalizer(() => applied.session.close);

      console.log(`[run] watching ${entry}`);

      const reload = () =>
        Effect.gen(function* () {
          const content = yield* readEntry(entry).pipe(
            Effect.catch((error) => {
              console.error(`[run] ${error.message}`);
              return Effect.succeed(undefined);
            }),
          );
          if (content === undefined || content === lastPlannedContent) return;
          lastPlannedContent = content;

          const nextManifest = yield* plan(entry, {
            resolveDir: yield* resolveDir(path),
          }).pipe(
            Effect.mapError((error) => new Error(error.message)),
            Effect.catch((error) => {
              console.error(`[run] plan failed: ${error.message}`);
              return Effect.succeed(undefined);
            }),
          );
          if (nextManifest === undefined) return;

          const changes = diff(applied.manifest, nextManifest);
          if (changes.requiresConsent) {
            printDiff(changes);
            const approved = yield* askConsent();
            if (!approved) {
              console.log(
                `[run] update rejected; keeping worker generation ${applied.session.generation}`,
              );
              return;
            }
            console.log("[run] update approved");
          } else if (!manifestEquals(applied.manifest, nextManifest)) {
            console.log("[run] applying update (no new permissions)");
          } else {
            console.log("[run] script changed; restarting worker");
          }

          yield* connectDeclared(nextManifest);
          const blocked = (yield* manager.summaries()).filter(
            (summary) => summary.status === "error" || summary.status === "reauth-required",
          );
          if (blocked.length > 0) {
            console.log(
              `[run] keeping worker generation ${applied.session.generation}; ${blocked
                .map((summary) => summary.id)
                .join(", ")} did not apply`,
            );
            return;
          }

          const nextValues = yield* refreshParamValues(
            nextManifest,
            options.params,
            resolveOptionsFor(nextManifest),
          ).pipe(
            Effect.catch((error) => {
              console.error(`[run] invalid params: ${error.message}`);
              return Effect.succeed(undefined);
            }),
          );
          if (nextValues === undefined) return;

          const nextSession = yield* startWorker(
            platform,
            entry,
            generation++,
            new RuntimeParamStore(nextValues),
            requestHandler,
            timerHandlers(nextManifest),
            databases,
          ).pipe(
            Effect.catch((error) => {
              console.error(`[run] could not start worker: ${error.message}`);
              return Effect.succeed(undefined);
            }),
          );
          if (nextSession === undefined) return;

          const snapshot = yield* timerScheduler.snapshot;
          const declarations = new Map(
            nextManifest.timers.map((timer) => [timer.name, timer]),
          );
          yield* timerScheduler.restore({
            version: 1,
            timers: snapshot.timers.filter((timer) => {
              const declaration = declarations.get(timer.timer);
              return (
                timer.state === "pending" &&
                declaration !== undefined &&
                declaration.payloadFingerprint === timer.payloadFingerprint
              );
            }),
          });

          bus.setActive(nextSession);
          currentManifest = nextManifest;
          currentSession = nextSession;
          const previous = applied.session;
          applied = {
            manifest: nextManifest,
            session: nextSession,
            content,
          };
          yield* previous.close;
        });

      return yield* watchEntry(entry, reload);
    }),
  );
