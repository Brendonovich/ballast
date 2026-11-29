import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Hex from "effect/encoding/Hex";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";
import { Socket } from "effect/socket";
import {
  agentError,
  type AgentError,
  type ConnectionAuth,
  type ConnectionField,
  type ConnectionIntegration,
  type ConnectionMode,
  type ConnectionSummary,
  type ConnectionValue,
  type CloudStatus,
  type PermissionStatus,
} from "@ballast/agent-protocol";
import {
  ConnectionUnavailable,
  type ConnectionRequestError,
} from "@ballast/core";
import type { Manifest } from "@ballast/core";
import { bindHost } from "@ballast/integration-sdk";
import * as Option from "effect/Option";
import type {
  DriverHost,
  DriverInstance,
  DriverPatch,
  DriverScript,
  DriverStartInput,
  IntegrationDriver,
  LoadedIntegration,
  ReconcileRecord,
  ServiceDriverHost,
} from "@ballast/integration-sdk";
import { readEnvironment } from "./config.ts";
import { descriptorsOf, loadIntegrations } from "./integrations.ts";
import { CloudLink } from "./cloud-link.ts";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.ts";
import { Logs } from "./telemetry.ts";
import type { LogInput } from "./telemetry.ts";
import { EventRouter } from "./telemetry.ts";

export interface ActiveScript {
  readonly projectId: string;
  readonly scriptId: string;
  readonly manifest: Manifest;
  readonly enabled: boolean;
}

export interface ReconcileInput {
  /** Scripts with a live worker generation. */
  readonly running: ReadonlyArray<ActiveScript>;
  /** Every discovered script with a current manifest, for bindings and scopes. */
  readonly known: ReadonlyArray<ActiveScript>;
  /** projectId -> "integration/slot" -> connection instance id. */
  readonly bindings?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const boundIdFor = (
  input: ReconcileInput,
  entry: ActiveScript,
  integration: string,
  slot: string,
): string | undefined =>
  input.bindings?.get(entry.projectId)?.get(integration + "/" + slot);

const slotsFor = (
  input: ReconcileInput,
  entry: ActiveScript,
  record: Pick<ConnectionRecord, "id" | "integration">,
): ReadonlyArray<string> =>
  entry.manifest.connections
    .filter(
      (connection) =>
        connection.integration === record.integration &&
        boundIdFor(input, entry, connection.integration, connection.slot) === record.id,
    )
    .map((connection) => connection.slot);

const usesConnection = (
  input: ReconcileInput,
  entry: ActiveScript,
  record: Pick<ConnectionRecord, "id" | "integration">,
): boolean => slotsFor(input, entry, record).length > 0;

/** A started driver and everything the service needs to retire it. */
interface StartedInstance {
  /** Identity token: patches from an older instance are dropped. */
  readonly token: object;
  readonly scope: Scope.Closeable;
  /** Undefined while the driver is still starting; patches already count. */
  readonly instance: DriverInstance | undefined;
  readonly configKey: string;
  readonly topicsKey: string;
}

interface ConnectionRecord {
  readonly id: string;
  readonly integration: string;
  readonly slot: string;
  readonly mode: ConnectionMode;
  readonly values: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly label: string;
  readonly manual: boolean;
  /** The user pressed Disconnect; do not reconnect until Connect. */
  readonly disabled: boolean;
  readonly instance: StartedInstance | undefined;
  readonly status: ConnectionSummary["status"];
  readonly lastError: string | undefined;
  readonly lastConnectedAt: number | undefined;
  readonly nextRetryAt: number | undefined;
  readonly grantedScopes: ReadonlyArray<string>;
  readonly account: ConnectionSummary["account"] | undefined;
  readonly needsReauth: boolean;
  readonly approval: ConnectionSummary["approval"] | undefined;
  readonly detailText: string | undefined;
}

interface StoredConnections {
  readonly version: 1;
  readonly connections: ReadonlyArray<{
    readonly id: string;
    readonly integration: string;
    readonly slot: string;
    readonly mode: ConnectionMode;
    readonly values: Readonly<Record<string, string>>;
    readonly label: string;
    readonly disabled?: boolean;
  }>;
}

interface StoredSecrets {
  readonly version: 1;
  readonly secrets: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const connectionsJsonPath = (path: Path.Path, dataDir: string): string =>
  path.join(dataDir, "connections.json");
const secretsJsonPath = (path: Path.Path, dataDir: string): string =>
  path.join(dataDir, "secrets.json");

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const splitId = (id: string): { integration: string; slot: string } | undefined => {
  const index = id.indexOf("/");
  if (index <= 0 || index === id.length - 1) return undefined;
  return { integration: id.slice(0, index), slot: id.slice(index + 1) };
};

const integrationDefinition = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  integration: string,
): ConnectionIntegration | undefined =>
  catalog.find((entry) => entry.integration === integration);

const titleOf = (catalog: ReadonlyArray<ConnectionIntegration>, integration: string): string =>
  integrationDefinition(catalog, integration)?.title ?? integration;

const locationOf = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  integration: string,
): ConnectionSummary["location"] => integrationDefinition(catalog, integration)?.location ?? "local";

const fieldsFor = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  integration: string,
): ReadonlyArray<ConnectionField> => integrationDefinition(catalog, integration)?.fields ?? [];

export interface ConnectionManagerService {
  /** Integration descriptors for the Add connection dialog. */
  readonly integrations: () => ReadonlyArray<ConnectionIntegration>;
  readonly summaries: () => Effect.Effect<ReadonlyArray<ConnectionSummary>>;
  readonly summary: (connectionId: string) => Effect.Effect<ConnectionSummary | undefined>;
  readonly require: (connectionId: string) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly create: (input: {
    readonly integration: string;
    readonly label: string;
    readonly config: Readonly<Record<string, string>>;
    readonly mode?: ConnectionMode;
  }) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly update: (input: {
    readonly id: string;
    readonly label?: string;
    readonly config?: Readonly<Record<string, string>>;
    readonly mode?: ConnectionMode;
  }) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly remove: (id: string) => Effect.Effect<void, AgentError>;
  readonly configure: (input: {
    readonly connectionId: string;
    readonly values: ReadonlyArray<{ readonly key: string; readonly value: string }>;
    readonly mode?: ConnectionMode;
  }) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly connect: (connectionId: string) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly disconnect: (connectionId: string) => Effect.Effect<ConnectionSummary, AgentError>;
  readonly startAuth: (input: {
    readonly connectionId: string;
    readonly mode?: ConnectionMode;
    readonly scopes?: ReadonlyArray<string>;
    readonly device?: boolean;
  }) => Effect.Effect<ConnectionAuth, AgentError>;
  readonly reconcile: (input: ReconcileInput) => Effect.Effect<void>;
  /** Shell-owned permissions, for `GetHealth.permissions`. */
  readonly permissions: () => Effect.Effect<{ readonly accessibility: PermissionStatus }>;
  /** Apply a shell-reported permission and reconcile affected drivers. */
  readonly reportShellPermission: (input: {
    readonly permission: "accessibility";
    readonly status: PermissionStatus;
  }) => Effect.Effect<void>;
  readonly request: (input: {
    readonly integration: string;
    readonly slot: string;
    /** Resolve a bound project slot to a service-level instance. */
    readonly connectionId?: string;
    readonly request: string;
    readonly input: unknown;
  }) => Effect.Effect<unknown, ConnectionRequestError>;
  readonly optionValues: (source: {
    readonly integration: string;
    readonly slot: string;
    readonly source: string;
    /** The bound connection instance, when the slot has one. */
    readonly connectionId?: string;
  }) => Effect.Effect<ReadonlyArray<string>, AgentError>;
  /** Wait for each connection to reach a usable state, for `ballast run`. */
  readonly ready: (connectionIds: ReadonlyArray<string>) => Effect.Effect<void, AgentError>;
  readonly close: () => Effect.Effect<void>;
}

export class ConnectionManager extends Context.Service<
  ConnectionManager,
  ConnectionManagerService
>()("ballast/service/ConnectionManager") {}

const noneRecord = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  integration: string,
  slot: string,
): ConnectionRecord => ({
  id: `${integration}/${slot}`,
  integration,
  slot,
  mode: "auto",
  values: {},
  secrets: {},
  label: titleOf(catalog, integration),
  manual: false,
  disabled: false,
  instance: undefined,
  status: "unconfigured",
  lastError: undefined,
  lastConnectedAt: undefined,
  nextRetryAt: undefined,
  grantedScopes: [],
  account: undefined,
  needsReauth: false,
  approval: undefined,
  detailText: undefined,
});

const loadStored = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  dataDir: string,
): Effect.Effect<
  {
    records: ReadonlyArray<ConnectionRecord>;
    secrets: Readonly<Record<string, Readonly<Record<string, string>>>>;
  },
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
  const path = yield* Path.Path;
  const connectionsValue = yield* readJson(connectionsJsonPath(path, dataDir)).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const secretsValue = yield* readJson(secretsJsonPath(path, dataDir)).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const records: Array<ConnectionRecord> = [];
  if (typeof connectionsValue === "object" && connectionsValue !== null) {
    const list = (connectionsValue as { connections?: unknown }).connections;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item !== "object" || item === null) continue;
        const entry = item as Record<string, unknown>;
        if (
          typeof entry["id"] !== "string" ||
          typeof entry["integration"] !== "string" ||
          typeof entry["slot"] !== "string"
        ) {
          continue;
        }
        const values: Record<string, string> = {};
        if (typeof entry["values"] === "object" && entry["values"] !== null) {
          for (const [key, value] of Object.entries(entry["values"] as object)) {
            if (typeof value === "string") values[key] = value;
          }
        }
        const mode: ConnectionMode =
          entry["mode"] === "local-app" || entry["mode"] === "cloud"
            ? entry["mode"]
            : "auto";
        const storedLabel =
          typeof entry["label"] === "string" && entry["label"] !== entry["slot"]
            ? entry["label"]
            : titleOf(catalog, entry["integration"]);
        records.push({
          ...noneRecord(catalog, entry["integration"], entry["slot"]),
          id: entry["id"],
          mode,
          values,
          label: storedLabel,
          disabled: entry["disabled"] === true,
        });
      }
    }
  }
  const secrets: Record<string, Readonly<Record<string, string>>> = {};
  if (typeof secretsValue === "object" && secretsValue !== null) {
    const value = (secretsValue as { secrets?: unknown }).secrets;
    if (typeof value === "object" && value !== null) {
      for (const [id, fields] of Object.entries(value as object)) {
        if (typeof fields !== "object" || fields === null) continue;
        const entry: Record<string, string> = {};
        for (const [key, secret] of Object.entries(fields as object)) {
          if (typeof secret === "string") entry[key] = secret;
        }
        secrets[id] = entry;
      }
    }
  }
  return { records, secrets };
  });

export interface ConnectionManagerOptions {
  readonly dataDir: string;
  /** Loaded integration packages; discovered from the environment by default. */
  readonly integrations?: ReadonlyArray<LoadedIntegration>;
  /**
   * Host adapters. The service leaves these unset and uses its own telemetry
   * and cloud link; `ballast run` and tests supply lightweight ones so the
   * manager does not need the whole service around it.
   */
  readonly publishInbound?: (event: {
    readonly integration: string;
    readonly slot: string;
    readonly topic: string;
    readonly payload: unknown;
    readonly connectionId?: string;
    readonly key?: string;
  }) => Effect.Effect<void>;
  readonly log?: (entry: LogInput) => Effect.Effect<void>;
  readonly cloud?: ServiceDriverHost["cloud"];
}

export const ConnectionManagerLive = (options: ConnectionManagerOptions) =>
  Layer.effect(
    ConnectionManager,
    Effect.gen(function* () {
      const logsOption = yield* Effect.serviceOption(Logs);
      const routerOption = yield* Effect.serviceOption(EventRouter);
      const cloudOption = yield* Effect.serviceOption(CloudLink);
      const logWrite =
        options.log ??
        ((entry: LogInput) =>
          Option.isSome(logsOption) ? logsOption.value.write(entry).pipe(Effect.asVoid) : Effect.void);
      const publishInbound =
        options.publishInbound ??
        ((event: {
          integration: string;
          slot: string;
          topic: string;
          payload: unknown;
          connectionId?: string;
          key?: string;
        }) => (Option.isSome(routerOption) ? routerOption.value.publishInbound(event) : Effect.void));
      const cloud: ServiceDriverHost["cloud"] =
        options.cloud ??
        (Option.isSome(cloudOption)
          ? {
              status: cloudOption.value.status,
              baseUrl: cloudOption.value.baseUrl,
              accessToken: cloudOption.value.accessToken,
              api: cloudOption.value.api,
              relay: cloudOption.value.relay,
              noteEvent: (at: number) => cloudOption.value.noteEvent(at),
            }
          : {
              status: Effect.succeed<CloudStatus>({ state: "signed-out" }),
              baseUrl: Effect.succeed(undefined),
              accessToken: Effect.succeed(undefined),
              api: Effect.succeed(undefined),
              relay: Effect.succeed(undefined),
              noteEvent: () => Effect.void,
            });
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const context = yield* Effect.context<never>();
      const platform = yield* Effect.context<
        | ChildProcessSpawner
        | SecureRandom.SecureRandom
        | FileSystem.FileSystem
        | Path.Path
        | Stdio.Stdio
      >();
      const parentScope = yield* Effect.scope;

      const loadedIntegrations =
        options.integrations ?? (yield* loadIntegrations().pipe(Effect.orDie));
      const catalog = descriptorsOf(loadedIntegrations);
      /** integration kind -> driver, from the discovered packages. */
      const driverDefinitions = new Map<string, IntegrationDriver>();
      for (const loaded of loadedIntegrations) {
        for (const [kind, definition] of Object.entries(loaded.module.drivers ?? {})) {
          driverDefinitions.set(kind, definition);
        }
      }
      const driverFor = (integration: string): IntegrationDriver | undefined =>
        driverDefinitions.get(integration);

      const loaded = yield* loadStored(catalog, options.dataDir).pipe(
        Effect.catch(() =>
          Effect.succeed({
            records: [] as ReadonlyArray<ConnectionRecord>,
            secrets: {} as Readonly<Record<string, Readonly<Record<string, string>>>>,
          }),
        ),
      );

      const state = yield* Ref.make<ReadonlyMap<string, ConnectionRecord>>(
        new Map(
          loaded.records.map((record) => [
            record.id,
            { ...record, secrets: loaded.secrets[record.id] ?? {} },
          ]),
        ),
      );
      const secretState = yield* Ref.make<Readonly<Record<string, Readonly<Record<string, string>>>>>(
        loaded.secrets,
      );
      const lastInput = yield* Ref.make<ReconcileInput>({ running: [], known: [] });
      /** Retry schedule for drivers that failed to start: id -> attempts and next try. */
      const retries = yield* Ref.make<
        ReadonlyMap<string, { readonly attempts: number; readonly nextAt: number }>
      >(new Map());
      /** Service-level drivers that serve requests without a connection record. */
      const sharedInstances = yield* Ref.make<ReadonlyMap<string, DriverInstance>>(new Map());
      const shellPermissions = yield* Ref.make<{ accessibility: PermissionStatus }>({
        accessibility: "unknown",
      });
      const semaphore = yield* Semaphore.make(1);

      const persist = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const records = yield* Ref.get(state);
          const secrets = yield* Ref.get(secretState);
          yield* Effect.gen(function* () {
            const stored: StoredConnections = {
              version: 1,
              connections: [...records.values()].map((record) => ({
                id: record.id,
                integration: record.integration,
                slot: record.slot,
                mode: record.mode,
                values: record.values,
                label: record.label,
                disabled: record.disabled,
              })),
            };
            yield* ensureDir(options.dataDir);
            yield* writeJsonAtomic(
              connectionsJsonPath(path, options.dataDir),
              stored,
              0o600,
            );
            const secretFile: StoredSecrets = { version: 1, secrets };
            yield* writeJsonAtomic(
              secretsJsonPath(path, options.dataDir),
              secretFile,
              0o600,
            );
          }).pipe(
            Effect.provideContext(platform),
            Effect.mapError(errorMessage),
            Effect.catch((reason) =>
              logWrite({
                level: "error",
                source: "connection",
                message: `could not save connection settings: ${reason}`,
              }),
            ),
          );
        });

      const records = (): Effect.Effect<ReadonlyArray<ConnectionRecord>> =>
        Effect.map(Ref.get(state), (current) => [...current.values()]);

      const getRecord = (id: string): Effect.Effect<ConnectionRecord | undefined> =>
        Effect.map(Ref.get(state), (current) => current.get(id));

      const ensureRecord = (id: string): Effect.Effect<ConnectionRecord> =>
        Effect.gen(function* () {
          const existing = yield* getRecord(id);
          if (existing !== undefined) return existing;
          const parts = splitId(id);
          if (parts === undefined) {
            return yield* Effect.die(new Error(`Invalid connection id "${id}"`));
          }
          const record = noneRecord(catalog, parts.integration, parts.slot);
          yield* Ref.update(state, (current) => {
            const next = new Map(current);
            next.set(id, record);
            return next;
          });
          return record;
        });

      const updateRecord = (
        id: string,
        update: (record: ConnectionRecord) => ConnectionRecord,
      ): Effect.Effect<ConnectionRecord> =>
        Effect.gen(function* () {
          const existing = yield* ensureRecord(id);
          const next = update(existing);
          yield* Ref.update(state, (current) => {
            const map = new Map(current);
            map.set(id, next);
            return map;
          });
          return next;
        });

      /** Merge a driver-reported patch into the service-owned record. */
      const applyPatch = (record: ConnectionRecord, patch: DriverPatch): ConnectionRecord => ({
        ...record,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.detail === undefined ? {} : { detailText: patch.detail ?? undefined }),
        ...(patch.lastError === undefined ? {} : { lastError: patch.lastError ?? undefined }),
        ...(patch.nextRetryAt === undefined ? {} : { nextRetryAt: patch.nextRetryAt ?? undefined }),
        ...(patch.lastConnectedAt === undefined
          ? {}
          : { lastConnectedAt: patch.lastConnectedAt }),
        ...(patch.account === undefined ? {} : { account: patch.account ?? undefined }),
        ...(patch.grantedScopes === undefined
          ? {}
          : { grantedScopes: [...patch.grantedScopes] }),
        ...(patch.needsReauth === undefined ? {} : { needsReauth: patch.needsReauth }),
        ...(patch.approval === undefined ? {} : { approval: patch.approval ?? undefined }),
      });

      const closeDriver = (record: ConnectionRecord): Effect.Effect<void> =>
        Effect.gen(function* () {
              const started = record.instance;
              if (started === undefined) return;
              if (started.instance?.stop !== undefined) {
                yield* started.instance.stop.pipe(
                  Effect.provideContext(platform),
                  Effect.provide(Layer.merge(FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal)),
                  Effect.provideService(Scope.Scope, started.scope),
                  Effect.catch((error) =>
                    logWrite({
                      level: "warn",
                      source: "connection",
                      message: `${record.id}: could not stop the driver cleanly: ${errorMessage(error)}`,
                    }),
                  ),
                );
              }
              yield* Scope.close(started.scope, Exit.void);
              yield* updateRecord(record.id, (current) => ({
                ...current,
                instance: undefined,
                status: "disconnected",
                nextRetryAt: undefined,
              }));
            });

      const requiredFieldsSet = (
        record: ConnectionRecord,
        mode: ConnectionMode = record.mode,
      ): boolean => {
        const definition = driverFor(record.integration);
        if (definition?.configured !== undefined) {
          return definition.configured({
            mode,
            values: record.values,
            secrets: record.secrets,
          });
        }
        const valueOf = (key: string): string | undefined =>
          record.values[key] ?? record.secrets[key];
        return fieldsFor(catalog, record.integration).some(
          (field) => field.required && (valueOf(field.key) ?? "") === "",
        )
          ? false
          : true;
      };

      const scopesRequiredFor = (record: ConnectionRecord): ReadonlyArray<string> => {
        const input = Effect.runSync(Ref.get(lastInput));
        const enabled = input.known.filter(
          (entry) =>
            entry.enabled ||
            input.running.some(
              (running) =>
                running.projectId === entry.projectId && running.scriptId === entry.scriptId,
            ),
        );
        return [
          ...new Set(
            enabled.flatMap((entry) =>
              entry.manifest.topics
                .filter(
                  (topic) =>
                    topic.integration === record.integration &&
                    boundIdFor(input, entry, topic.integration, topic.slot) === record.id,
                )
                .flatMap((topic) => topic.scopes)
                .concat(
                  entry.manifest.requests
                    .filter(
                      (request) =>
                        request.integration === record.integration &&
                        boundIdFor(input, entry, request.integration, request.slot) ===
                          record.id,
                    )
                    .flatMap((request) => request.scopes),
                ),
            ),
          ),
        ];
      };

      const statusOf = (record: ConnectionRecord): ConnectionSummary["status"] => {
        if (record.status === "error") return "error";
        const definition = integrationDefinition(catalog, record.integration);
        if (record.needsReauth) return "reauth-required";
        if (definition?.requiresAuth === true) {
          const required = scopesRequiredFor(record);
          if (required.some((scope) => !record.grantedScopes.includes(scope))) {
            return "reauth-required";
          }
        }
        if (record.instance !== undefined) return record.status;
        return requiredFieldsSet(record) ? "disconnected" : "unconfigured";
      };

      const summaryOf = (record: ConnectionRecord): ConnectionSummary => {
        const input = Effect.runSync(Ref.get(lastInput));
        const boundBy: Array<{ readonly projectId: string; readonly slot: string }> = [];
        for (const entry of input.known) {
          for (const connection of entry.manifest.connections) {
            const explicit = input.bindings
              ?.get(entry.projectId)
              ?.get(connection.integration + "/" + connection.slot);
            if (explicit === record.id) {
              boundBy.push({ projectId: entry.projectId, slot: connection.slot });
            }
          }
        }
        const required = scopesRequiredFor(record);
        // Only auth integrations have an account grant. For everything else a
        // live driver is what satisfies the script's scopes: the record keeps
        // no grant of its own, so consent diffs still fire for new scopes.
        const granted =
          integrationDefinition(catalog, record.integration)?.requiresAuth === true
            ? record.grantedScopes
            : record.instance !== undefined
              ? required
              : record.grantedScopes;
        const missing = required.filter((scope) => !granted.includes(scope));
        const fields = fieldsFor(catalog, record.integration);
        const values: Array<ConnectionValue> = fields.map((field) => {
          if (field.kind === "secret") {
            return {
              key: field.key,
              isSecret: true,
              isSet: (record.secrets[field.key] ?? "").length > 0,
            };
          }
          const value = record.values[field.key];
          return {
            key: field.key,
            ...(value === undefined ? {} : { value }),
            isSecret: false,
            isSet: value !== undefined && value !== "",
          };
        });
        const status = statusOf(record);
        const requiresAuth = integrationDefinition(catalog, record.integration)?.requiresAuth === true;
        return {
          id: record.id,
          integration: record.integration,
          slot: record.slot,
          title: titleOf(catalog, record.integration),
          label: record.label,
          location: locationOf(catalog, record.integration),
          mode: record.mode,
          status,
          fields,
          values,
          scopes: { granted: [...granted], required, missing },
          boundBy,
          ...(record.account === undefined ? {} : { account: record.account }),
          ...(record.detailText === undefined ? {} : { detail: record.detailText }),
          ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
          ...(record.nextRetryAt === undefined
            ? {}
            : { nextRetryAt: record.nextRetryAt }),
          ...(record.lastConnectedAt === undefined
            ? {}
            : { lastConnectedAt: record.lastConnectedAt }),
          ...(record.approval === undefined ? {} : { approval: record.approval }),
          requiresAuth:
            requiresAuth &&
            (record.account === undefined || missing.length > 0 || record.needsReauth),
        };
      };

      const integrations = (): ReadonlyArray<ConnectionIntegration> =>
        descriptorsOf(loadedIntegrations, process.env);

      const summaries = (): Effect.Effect<ReadonlyArray<ConnectionSummary>> =>
        Effect.map(records(), (items) => items.map(summaryOf));

      const summary = (id: string): Effect.Effect<ConnectionSummary | undefined> =>
        Effect.map(getRecord(id), (record) =>
          record === undefined ? undefined : summaryOf(record),
        );

      const require = (id: string): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const found = yield* summary(id);
          if (found === undefined) {
            return yield* Effect.fail(
              agentError("not-found", `No connection "${id}"`),
            );
          }
          return found;
        });

      // -------------------------------------------------------------------
      // Driver hosting. Nothing below names an integration: the packages the
      // registry discovered supply behaviour, the service supplies lifecycle.
      // -------------------------------------------------------------------

      const provideDriver = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, never> =>
        effect.pipe(
          Effect.provide(Layer.merge(FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal)),
          Effect.provideContext(platform),
        ) as Effect.Effect<A, E, never>;

      const topicsFor = (record: ConnectionRecord, input: ReconcileInput) =>
        input.running.flatMap((entry) => {
          const slots = new Set(slotsFor(input, entry, record));
          return entry.manifest.topics.filter(
            (topic) => topic.integration === record.integration && slots.has(topic.slot),
          );
        });

      const requestEntriesFor = (record: ConnectionRecord, input: ReconcileInput) =>
        input.running.flatMap((entry) => {
          const slots = new Set(slotsFor(input, entry, record));
          return entry.manifest.requests
            .filter(
              (request) => request.integration === record.integration && slots.has(request.slot),
            )
            .map((request) => ({
              request: request.request,
              slot: request.slot,
              scopes: request.scopes,
            }));
        });

      const scriptsFor = (record: ConnectionRecord, input: ReconcileInput): ReadonlyArray<DriverScript> =>
        input.running
          .filter((entry) => usesConnection(input, entry, record))
          .map((entry) => ({
            projectId: entry.projectId,
            scriptId: entry.scriptId,
            manifest: entry.manifest,
            slots: slotsFor(input, entry, record),
          }));

      const startInputFor = (
        record: ConnectionRecord,
        input: ReconcileInput,
        mode: ConnectionMode,
      ): DriverStartInput => ({
        integration: record.integration,
        slot: record.slot,
        connectionId: record.id,
        mode,
        values: record.values,
        secrets: record.secrets,
        scripts: scriptsFor(record, input),
        requiredScopes: scopesForRunning(record, input),
      });

      /** Scopes the running scripts need, as opposed to every known script. */
      const scopesForRunning = (record: ConnectionRecord, input: ReconcileInput): ReadonlyArray<string> =>
        [
          ...new Set(
            input.running.flatMap((entry) => {
              const slots = new Set(slotsFor(input, entry, record));
              return entry.manifest.topics
                .filter(
                  (topic) => topic.integration === record.integration && slots.has(topic.slot),
                )
                .flatMap((topic) => topic.scopes)
                .concat(
                  entry.manifest.requests
                    .filter(
                      (request) =>
                        request.integration === record.integration && slots.has(request.slot),
                    )
                    .flatMap((request) => request.scopes),
                );
            }),
          ),
        ];

      const accountSlots: Effect.Effect<ReadonlyMap<string, string>> = Effect.gen(function* () {
        const input = yield* Ref.get(lastInput);
        const map = new Map<string, string>();
        const entries = [...input.known, ...input.running];
        for (const item of yield* records()) {
          const userId = item.account?.id;
          if (userId === undefined) continue;
          // Legacy records are named by their slot. Instances are opaque, so
          // resolve the project requirement slots explicitly bound to them.
          map.set(item.slot, userId);
          for (const entry of entries) {
            for (const slot of slotsFor(input, entry, item)) {
              map.set(slot, userId);
            }
          }
        }
        return map;
      });

      const serviceHost: ServiceDriverHost = {
        dataDir: options.dataDir,
        env: (keys) => readEnvironment(keys),
        patch: (connectionId, patch) =>
          updateRecord(connectionId, (current) => applyPatch(current, patch)).pipe(Effect.asVoid),
        publish: ({ integration, connectionId, slot, topic, payload, key }) => {
          Effect.runForkWith(context)(
            publishInbound({
              integration,
              slot,
              topic,
              payload,
              ...(connectionId === undefined ? {} : { connectionId }),
              ...(key === undefined ? {} : { key }),
            }),
          );
        },
        runningScripts: Effect.map(Ref.get(lastInput), (input) =>
          input.running.map((entry) => ({
            projectId: entry.projectId,
            scriptId: entry.scriptId,
            manifest: entry.manifest,
          })),
        ),
        log: (level, message) => logWrite({ level, source: "connection", message }),
        accountSlots,
        permissions: Effect.map(Ref.get(shellPermissions), (value) => ({
          accessibility: value.accessibility,
        })),
        cloud: {
          status: cloud.status,
          baseUrl: cloud.baseUrl,
          accessToken: cloud.accessToken,
          api: cloud.api,
          relay: cloud.relay,
          noteEvent: (at) => cloud.noteEvent(at),
        },
        openUrl: () => Effect.void,
        serviceScope: Effect.succeed(parentScope),
        reconcile: Effect.suspend(() => reconcileWith(Effect.runSync(Ref.get(lastInput)))),
      };

      const isCurrentInstance = (id: string, token: object): boolean =>
        Effect.runSync(Ref.get(state)).get(id)?.instance?.token === token;

      const hostFor = (record: ConnectionRecord, token?: object): DriverHost =>
        bindHost(
          serviceHost,
          { integration: record.integration, slot: record.slot, connectionId: record.id },
          token === undefined ? () => true : () => isCurrentInstance(record.id, token),
        );

      const markDriverError = (
        record: ConnectionRecord,
        error: AgentError,
      ): Effect.Effect<ConnectionRecord> =>
        updateRecord(record.id, (current) => ({
          ...current,
          status: "error",
          lastError: error.message,
          detailText: error.message,
          ...(error.tag === "unauthorized" ? { needsReauth: true } : {}),
        })).pipe(
          Effect.andThen(
            logWrite({
              level: "warn",
              source: "connection",
              message: `${record.id}: ${error.message}`,
            }),
          ),
          Effect.as(record),
        );

      const startInstance = (
        record: ConnectionRecord,
        definition: IntegrationDriver,
        mode: ConnectionMode,
        configKey: string,
        topicsKey: string,
      ): Effect.Effect<ConnectionRecord, AgentError> =>
        Effect.gen(function* () {
          const start = definition.start;
          if (start === undefined) {
            return yield* Effect.fail(
              agentError(
                "invalid",
                `"${record.integration}" has no per-connection driver`,
              ),
            );
          }
          const input = yield* Ref.get(lastInput);
          const scope = yield* Scope.make();
          const token = {};
          // Register the token before starting: a driver's first status,
          // account and scope patches must not be dropped as stale.
          yield* updateRecord(record.id, (current) => ({
            ...current,
            instance: {
              token,
              scope,
              instance: undefined,
              configKey,
              topicsKey,
            },
          }));
          const instance = yield* start(
            startInputFor(record, input, mode),
            hostFor(record, token),
          ).pipe(
              Effect.provideService(Scope.Scope, scope),
              provideDriver,
              Effect.onError(() => Scope.close(scope, Exit.void)),
            );
          return yield* updateRecord(record.id, (current) => ({
            ...current,
            instance: { ...current.instance, token, scope, instance, configKey, topicsKey },
          }));
        });

      const ensureDriver = (record: ConnectionRecord): Effect.Effect<ConnectionRecord> =>
        Effect.gen(function* () {
          const input = yield* Ref.get(lastInput);
          const scheduled = (yield* Ref.get(retries)).get(record.id);
          if (
            record.instance === undefined &&
            scheduled !== undefined &&
            scheduled.nextAt > Date.now()
          ) {
            return record;
          }
          const uses = input.running.filter((entry) => usesConnection(input, entry, record));
          const active = !record.disabled && (uses.length > 0 || record.manual);
          const cloudStatus = yield* cloud.status;
          const mode: ConnectionMode =
            record.mode === "auto"
              ? cloudStatus.state === "signed-in"
                ? "cloud"
                : "local-app"
              : record.mode;
          const topicEntries = topicsFor(record, input).map((topic) => ({
            topic: topic.topic,
            ...(topic.condition === undefined ? {} : { condition: topic.condition }),
            scopes: topic.scopes,
            onStale: topic.onStale,
            maxAgeMs: topic.maxAgeMs,
          }));
          const topicsKey = JSON.stringify(topicEntries);
          const shellPermission = (yield* Ref.get(shellPermissions)).accessibility;
          const configKey = JSON.stringify({
            active,
            mode,
            topics: topicEntries,
            requests: requestEntriesFor(record, input),
            values: record.values,
            secrets: Object.keys(record.secrets).sort(),
            cloud: cloudStatus.state,
            permission: shellPermission,
          });

          if (!active) {
            if (record.instance !== undefined) yield* closeDriver(record);
            const current = yield* getRecord(record.id);
            if (current === undefined) return record;
            return yield* updateRecord(record.id, (value) => ({
              ...value,
              status: requiredFieldsSet(value) ? "disconnected" : "unconfigured",
            }));
          }
          if (record.instance !== undefined && record.instance.configKey === configKey) {
            if (
              record.instance.instance?.setTopics !== undefined &&
              record.instance.topicsKey !== topicsKey
            ) {
              yield* record.instance.instance
                .setTopics(topicsFor(record, input))
                .pipe(
                  provideDriver,
                  Effect.catch((error) =>
                    logWrite({
                      level: "warn",
                      source: "connection",
                      message: `${record.id}: could not update topics: ${errorMessage(error)}`,
                    }),
                  ),
                );
              yield* updateRecord(record.id, (current) => ({
                ...current,
                instance:
                  current.instance === undefined
                    ? undefined
                    : { ...current.instance, topicsKey },
              }));
            }
            return record;
          }
          if (record.instance !== undefined) yield* closeDriver(record);
          if (record.needsReauth) {
            return yield* updateRecord(record.id, (current) => ({
              ...current,
              status: "reauth-required",
              lastError:
                current.lastError ?? "This account must be reconnected before it can run",
            }));
          }
          const descriptor = integrationDefinition(catalog, record.integration);
          if (descriptor?.requiresAuth === true) {
            const missing = scopesForRunning(record, input).filter(
              (scope) => !record.grantedScopes.includes(scope),
            );
            if (missing.length > 0) {
              return yield* updateRecord(record.id, (current) => ({
                ...current,
                status: "reauth-required",
                lastError: "Missing required scopes: " + missing.join(", "),
              }));
            }
          }
          if (!requiredFieldsSet(record, mode)) {
            return yield* updateRecord(record.id, (current) => ({
              ...current,
              status: "unconfigured",
              lastError: "Connection settings are incomplete",
            }));
          }
          const definition = driverFor(record.integration);
          if (definition === undefined || definition.start === undefined) {
            return yield* updateRecord(record.id, (current) => ({
              ...current,
              status: "error",
              lastError:
                definition === undefined
                  ? `No driver is installed for integration "${record.integration}"`
                  : `"${record.integration}" is a service-level integration and has no connection driver`,
            }));
          }
          return yield* startInstance(record, definition, mode, configKey, topicsKey).pipe(
            Effect.catchCause((cause) =>
              // A driver defect must not take down every other connection.
              markDriverError(record, agentError("upstream", Cause.pretty(cause))),
            ),
          );
        });

      /** Refresh account/scope metadata for every record that supports it. */
      const probeRecords = (input: ReconcileInput): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (const record of yield* records()) {
            const definition = driverFor(record.integration);
            if (definition?.probe === undefined) continue;
            const cloudStatus = yield* cloud.status;
            const mode: ConnectionMode =
              record.mode === "auto"
                ? cloudStatus.state === "signed-in"
                  ? "cloud"
                  : "local-app"
                : record.mode;
            yield* definition
              .probe(startInputFor(record, input, mode), hostFor(record))
              .pipe(
                provideDriver,
                Effect.flatMap((patch) => serviceHost.patch(record.id, patch)),
                Effect.catch((error) =>
                  serviceHost.patch(record.id, { lastError: errorMessage(error) }),
                ),
              );
          }
        });

      /** Service-level drivers: one shared runtime per kind, after the records. */
      const reconcileServices = (input: ReconcileInput): Effect.Effect<void> =>
        Effect.gen(function* () {
          const cloudStatus = yield* cloud.status;
          const current = yield* records();
          for (const [kind, definition] of driverDefinitions) {
            if (definition.reconcile === undefined) continue;
            const recordsForKind: Array<ReconcileRecord> = current
              .filter((record) => record.integration === kind)
              .map((record) => {
                const mode: ConnectionMode =
                  record.mode === "auto"
                    ? cloudStatus.state === "signed-in"
                      ? "cloud"
                      : "local-app"
                    : record.mode;
                return {
                  ...startInputFor(record, input, mode),
                  running: record.instance !== undefined,
                };
              });
            const instance = yield* definition
              .reconcile(recordsForKind, serviceHost)
              .pipe(provideDriver);
            yield* Ref.update(sharedInstances, (current) => {
              const next = new Map(current);
              if (instance === undefined) next.delete(kind);
              else next.set(kind, instance);
              return next;
            });
          }
        });

      const reconcileWith = (input: ReconcileInput): Effect.Effect<void> =>
        semaphore.withPermit(
          Effect.gen(function* () {
            yield* Ref.set(lastInput, input);
            const ids = new Set<string>();
            for (const record of yield* records()) ids.add(record.id);
            for (const entry of [...input.known, ...input.running]) {
              const projectBindings = input.bindings?.get(entry.projectId);
              if (projectBindings === undefined) continue;
              for (const connection of entry.manifest.connections) {
                const bound = projectBindings.get(
                  connection.integration + "/" + connection.slot,
                );
                if (bound !== undefined) ids.add(bound);
              }
            }
            for (const id of ids) yield* ensureRecord(id);
            yield* probeRecords(input);
            for (const record of yield* records()) {
              yield* ensureDriver(record).pipe(
                Effect.catchCause((cause) =>
                  markDriverError(record, agentError("upstream", Cause.pretty(cause))),
                ),
              );
            }
            yield* reconcileServices(input).pipe(
              Effect.catchCause((cause) =>
                logWrite({
                  level: "error",
                  source: "connection",
                  message: "Service-level reconcile failed: " + Cause.pretty(cause),
                }),
              ),
            );
          }),
        );

      const reconcile = (input: ReconcileInput): Effect.Effect<void> => reconcileWith(input);

      const retryDelay = (attempts: number): number =>
        Math.min(30_000, 1_000 * 2 ** Math.min(attempts, 5));

      /**
       * Reconnect policy: an active connection that failed to start keeps
       * retrying with exponential backoff until it connects, its settings
       * change, or the user disconnects it. Explicit Connect, Disconnect and
       * Configure clear the schedule and reconcile at once.
       */
      yield* Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep("1 second");
          const input = yield* Ref.get(lastInput);
          const current = yield* Ref.get(state);
          const now = Date.now();
          const next = new Map(yield* Ref.get(retries));
          const due: string[] = [];
          for (const record of current.values()) {
            if (record.instance !== undefined) {
              // Drivers with their own retry loop publish nextRetryAt
              // themselves; only clear the deadline this loop scheduled.
              const ours = next.delete(record.id);
              if (ours && record.nextRetryAt !== undefined) {
                yield* updateRecord(record.id, (value) => ({
                  ...value,
                  nextRetryAt: undefined,
                }));
              }
              continue;
            }
            const active =
              !record.disabled &&
              (record.manual || input.running.some((entry) => usesConnection(input, entry, record)));
            if (
              !active ||
              driverFor(record.integration)?.retry === false ||
              record.needsReauth ||
              !requiredFieldsSet(record) ||
              (record.status !== "error" && record.status !== "disconnected")
            ) {
              next.delete(record.id);
              if (record.nextRetryAt !== undefined) {
                yield* updateRecord(record.id, (value) => ({
                  ...value,
                  nextRetryAt: undefined,
                }));
              }
              continue;
            }
            const entry = next.get(record.id);
            if (entry === undefined) {
              next.set(record.id, { attempts: 0, nextAt: now + 1_000 });
              continue;
            }
            if (entry.nextAt <= now) due.push(record.id);
          }
          if (due.length === 0) {
            yield* Ref.set(retries, next);
            continue;
          }
          for (const id of due) {
            next.set(id, { attempts: next.get(id)?.attempts ?? 0, nextAt: now });
          }
          yield* Ref.set(retries, next);
          yield* reconcile(input);
          const after = yield* Ref.get(state);
          for (const id of due) {
            const record = after.get(id);
            if (record?.instance !== undefined || record?.status === "connected") continue;
            const attempts = (next.get(id)?.attempts ?? 0) + 1;
            const nextAt = Date.now() + retryDelay(attempts);
            yield* Ref.update(retries, (latest) => {
              const updated = new Map(latest);
              updated.set(id, { attempts, nextAt });
              return updated;
            });
            yield* updateRecord(id, (value) => ({ ...value, nextRetryAt: nextAt }));
          }
        }
      }).pipe(Effect.forkIn(parentScope));

      const permissions = (): Effect.Effect<{ readonly accessibility: PermissionStatus }> =>
        Effect.map(Ref.get(shellPermissions), (value) => ({
          accessibility: value.accessibility,
        }));

      const reportShellPermission = (input: {
        readonly permission: "accessibility";
        readonly status: PermissionStatus;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Ref.set(shellPermissions, { accessibility: input.status });
          for (const record of yield* records()) {
            const report = record.instance?.instance?.reportPermission;
            if (report === undefined) continue;
            yield* report(input.permission, input.status).pipe(
              provideDriver,
              Effect.catch((error) =>
                logWrite({
                  level: "warn",
                  source: "connection",
                  message: `${record.id}: could not apply the permission change: ${errorMessage(error)}`,
                }),
              ),
            );
          }
          yield* reconcile(yield* Ref.get(lastInput));
        });

      const configure = (input: {
        readonly connectionId: string;
        readonly values: ReadonlyArray<{ readonly key: string; readonly value: string }>;
        readonly mode?: ConnectionMode;
      }): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const existing = yield* getRecord(input.connectionId);
          const parts = existing === undefined ? splitId(input.connectionId) : undefined;
          if (existing === undefined && parts === undefined) {
            return yield* Effect.fail(
              agentError("invalid", `Invalid connection id "${input.connectionId}"`),
            );
          }
          const integration = existing?.integration ?? parts?.integration ?? "";
          if (integrationDefinition(catalog, integration) === undefined) {
            return yield* Effect.fail(
              agentError(
                "invalid",
                `Unknown connection integration "${integration}"`,
              ),
            );
          }
          const record = existing ?? (yield* ensureRecord(input.connectionId));
          const fields = new Map(fieldsFor(catalog, record.integration).map((field) => [field.key, field]));
          const values = { ...record.values };
          const secrets = { ...record.secrets };
          for (const value of input.values) {
            const field = fields.get(value.key);
            if (field === undefined) {
              return yield* Effect.fail(
                agentError(
                  "invalid",
                  `Connection ${record.id} has no field "${value.key}"`,
                ),
              );
            }
            if (field.kind === "secret") {
              if (value.value === "") delete secrets[value.key];
              else secrets[value.key] = value.value;
            } else if (value.value === "") {
              delete values[value.key];
            } else {
              values[value.key] = value.value;
            }
          }
          const mode = input.mode ?? record.mode;
          yield* Ref.update(retries, (current) => {
            if (!current.has(record.id)) return current;
            const next = new Map(current);
            next.delete(record.id);
            return next;
          });
          yield* updateRecord(record.id, (current) => ({
            ...current,
            values,
            secrets,
            mode,
            disabled: false,
            lastError: undefined,
            nextRetryAt: undefined,
          }));
          yield* Ref.update(secretState, (current) => ({
            ...current,
            [record.id]: secrets,
          }));
          yield* persist();
          yield* reconcile(yield* Ref.get(lastInput));
          return yield* require(record.id);
        });

      const create = (input: {
        readonly integration: string;
        readonly label: string;
        readonly config: Readonly<Record<string, string>>;
        readonly mode?: ConnectionMode;
      }): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const label = input.label.trim();
          if (label === "") {
            return yield* Effect.fail(agentError("invalid", "A connection label is required"));
          }
          const fields = new Map(fieldsFor(catalog, input.integration).map((field) => [field.key, field]));
          if (fields.size === 0) {
            return yield* Effect.fail(
              agentError("invalid", `Unknown connection integration "${input.integration}"`),
            );
          }
          const id = `conn_${Hex.encode(yield* crypto.randomBytes(6).pipe(Effect.orDie))}`;
          const values: Record<string, string> = {};
          const secrets: Record<string, string> = {};
          for (const [key, value] of Object.entries(input.config)) {
            const field = fields.get(key);
            if (field === undefined) {
              return yield* Effect.fail(
                agentError("invalid", `Connection ${input.integration} has no field "${key}"`),
              );
            }
            if (field.kind === "secret") secrets[key] = value;
            else values[key] = value;
          }
          const record: ConnectionRecord = {
            ...noneRecord(catalog, input.integration, id),
            id,
            label,
            values,
            secrets,
            manual: true,
          };
          yield* Ref.update(state, (current) => {
            const next = new Map(current);
            next.set(id, record);
            return next;
          });
          yield* Ref.update(secretState, (current) => ({ ...current, [id]: secrets }));
          yield* persist();
          yield* reconcile(yield* Ref.get(lastInput));
          return yield* require(id);
        });

      const update = (input: {
        readonly id: string;
        readonly label?: string;
        readonly config?: Readonly<Record<string, string>>;
        readonly mode?: ConnectionMode;
      }): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const record = yield* getRecord(input.id);
          if (record === undefined) {
            return yield* Effect.fail(agentError("not-found", `No connection "${input.id}"`));
          }
          const label = input.label?.trim() ?? record.label;
          if (label === "") {
            return yield* Effect.fail(agentError("invalid", "A connection label is required"));
          }
          const fields = new Map(fieldsFor(catalog, record.integration).map((field) => [field.key, field]));
          const values = { ...record.values };
          const secrets = { ...record.secrets };
          for (const [key, value] of Object.entries(input.config ?? {})) {
            const field = fields.get(key);
            if (field === undefined) {
              return yield* Effect.fail(
                agentError("invalid", `Connection ${record.integration} has no field "${key}"`),
              );
            }
            if (field.kind === "secret") {
              if (value === "") delete secrets[key];
              else secrets[key] = value;
            } else if (value === "") {
              delete values[key];
            } else {
              values[key] = value;
            }
          }
          yield* updateRecord(input.id, (current) => ({
            ...current,
            label,
            values,
            secrets,
            mode: input.mode ?? current.mode,
            lastError: undefined,
          }));
          yield* Ref.update(secretState, (current) => ({ ...current, [input.id]: secrets }));
          yield* persist();
          yield* reconcile(yield* Ref.get(lastInput));
          return yield* require(input.id);
        });

      const remove = (id: string): Effect.Effect<void, AgentError> =>
        Effect.gen(function* () {
          const record = yield* getRecord(id);
          if (record === undefined) {
            return yield* Effect.fail(agentError("not-found", `No connection "${id}"`));
          }
          const boundBy = summaryOf(record).boundBy;
          if (boundBy.length > 0) {
            return yield* Effect.fail(
              agentError(
                "conflict",
                `Connection "${record.label}" is bound to ${boundBy.length} project slot(s); unbind it first`,
              ),
            );
          }
          yield* closeDriver(record);
          yield* Ref.update(state, (current) => {
            if (!current.has(id)) return current;
            const next = new Map(current);
            next.delete(id);
            return next;
          });
          yield* Ref.update(secretState, (current) => {
            const next = { ...current };
            delete next[id];
            return next;
          });
          yield* persist();
        });

      const connect = (connectionId: string): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const record = yield* getRecord(connectionId);
          if (record === undefined) {
            return yield* Effect.fail(
              agentError("not-found", `No connection "${connectionId}"`),
            );
          }
          yield* Ref.update(retries, (current) => {
            if (!current.has(connectionId)) return current;
            const next = new Map(current);
            next.delete(connectionId);
            return next;
          });
          yield* updateRecord(connectionId, (current) => ({
            ...current,
            manual: true,
            disabled: false,
            nextRetryAt: undefined,
          }));
          // An explicit reconnect must retry the transport even when its
          // desired configuration is unchanged (for example after an outage).
          if (record.instance !== undefined) yield* closeDriver(record);
          yield* reconcile(yield* Ref.get(lastInput));
          yield* ready([connectionId]).pipe(Effect.catch(() => Effect.void));
          return yield* require(connectionId);
        });

      const disconnect = (connectionId: string): Effect.Effect<ConnectionSummary, AgentError> =>
        Effect.gen(function* () {
          const record = yield* getRecord(connectionId);
          if (record === undefined) {
            return yield* Effect.fail(
              agentError("not-found", `No connection "${connectionId}"`),
            );
          }
          yield* Ref.update(retries, (current) => {
            if (!current.has(connectionId)) return current;
            const next = new Map(current);
            next.delete(connectionId);
            return next;
          });
          yield* updateRecord(connectionId, (current) => ({
            ...current,
            manual: false,
            disabled: true,
            nextRetryAt: undefined,
          }));
          yield* reconcile(yield* Ref.get(lastInput));
          return yield* require(connectionId);
        });

      const startAuth = (input: {
        readonly connectionId: string;
        readonly mode?: ConnectionMode;
        readonly scopes?: ReadonlyArray<string>;
        readonly device?: boolean;
      }): Effect.Effect<ConnectionAuth, AgentError> =>
        Effect.gen(function* () {
          const record = yield* ensureRecord(input.connectionId);
          const definition = driverFor(record.integration);
          if (definition?.auth === undefined) {
            return yield* Effect.fail(
              agentError("invalid", `${record.id} does not use a browser authorization flow`),
            );
          }
          const input0 = yield* Ref.get(lastInput);
          const cloudStatus = yield* cloud.status;
          const requestedMode = input.mode ?? record.mode;
          const mode: ConnectionMode =
            requestedMode === "auto"
              ? cloudStatus.state === "signed-in"
                ? "cloud"
                : "local-app"
              : requestedMode;
          return yield* definition.auth(
            {
              ...startInputFor(record, input0, mode),
              ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
              ...(input.device === undefined ? {} : { device: input.device }),
            },
            hostFor(record),
          ).pipe(provideDriver);
        });

      const request = (input: {
        readonly integration: string;
        readonly slot: string;
        readonly connectionId?: string;
        readonly request: string;
        readonly input: unknown;
      }): Effect.Effect<unknown, ConnectionRequestError> =>
        Effect.gen(function* () {
          const id = input.connectionId ?? `${input.integration}/${input.slot}`;
          const record = yield* getRecord(id);
          if (record === undefined) {
            const shared = (yield* Ref.get(sharedInstances)).get(input.integration);
            if (shared !== undefined) {
              return yield* shared.request(input.request, input.input, input.slot);
            }
            return yield* Effect.fail(
              new ConnectionUnavailable({
                integration: input.integration,
                slot: input.slot,
                connectionId: id,
                message: `No connection ${id}`,
              }),
            );
          }
          if (record.instance?.instance === undefined) {
            const shared = (yield* Ref.get(sharedInstances)).get(input.integration);
            if (shared !== undefined) {
              return yield* shared.request(input.request, input.input, input.slot);
            }
            return yield* Effect.fail(
              new ConnectionUnavailable({
                integration: record.integration,
                slot: record.slot,
                connectionId: record.id,
                message: `Connection ${id} is not connected`,
              }),
            );
          }
          return yield* record.instance.instance.request(input.request, input.input, input.slot);
        });

      const waitForConnected = (id: string): Effect.Effect<void, AgentError> =>
        Effect.gen(function* () {
          const started = Date.now();
          while (Date.now() - started < 10_000) {
            const record = yield* getRecord(id);
            if (record === undefined) {
              return yield* Effect.fail(agentError("not-found", `No connection "${id}"`));
            }
            if (record?.status === "connected") return;
            if (record?.status === "error" || record?.status === "reauth-required") {
              return yield* Effect.fail(
                agentError(
                  record.status === "reauth-required" ? "unauthorized" : "upstream",
                  record.lastError ?? `Connection ${id} is not connected`,
                ),
              );
            }
            yield* Effect.sleep("100 millis");
          }
          const record = yield* getRecord(id);
          return yield* Effect.fail(
            agentError(
              "upstream",
              record?.lastError ?? `Connection ${id} did not connect within 10s`,
            ),
          );
        });

      const optionValues = (source: {
        readonly integration: string;
        readonly slot: string;
        readonly source: string;
        readonly connectionId?: string;
      }): Effect.Effect<ReadonlyArray<string>, AgentError> =>
        Effect.gen(function* () {
          const id = source.connectionId ?? `${source.integration}/${source.slot}`;
          const existing = yield* getRecord(id);
          const shared = (yield* Ref.get(sharedInstances)).get(source.integration);
          if (
            shared?.optionValues !== undefined &&
            (existing === undefined || existing.instance?.instance === undefined)
          ) {
            return yield* shared.optionValues(source.source).pipe(
              Effect.mapError((error) => agentError("upstream", error.message)),
            );
          }
          if (driverFor(source.integration)?.start === undefined) {
            return yield* Effect.fail(
              agentError(
                "upstream",
                `The service-level ${source.integration} driver has no option source ${source.source}`,
              ),
            );
          }
          const record = yield* ensureRecord(id);
          if (!record.manual) {
            yield* updateRecord(id, (current) => ({ ...current, manual: true }));
            yield* reconcile(yield* Ref.get(lastInput));
          }
          const updated = yield* getRecord(id);
          if (updated?.instance?.instance?.optionValues === undefined) {
            return yield* Effect.fail(
              agentError(
                "invalid",
                updated?.lastError ?? `No option provider for ${id}/${source.source}`,
              ),
            );
          }
          yield* waitForConnected(id).pipe(Effect.catch(() => Effect.void));
          const resolve = updated.instance.instance.optionValues;
          return yield* resolve(source.source).pipe(
            Effect.mapError((error) => agentError("upstream", error.message)),
          );
        });

      const close = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (const definition of driverDefinitions.values()) {
            if (definition.close === undefined) continue;
            yield* definition.close(serviceHost).pipe(provideDriver);
          }
          for (const record of yield* records()) {
            yield* closeDriver(record);
          }
          yield* Ref.set(sharedInstances, new Map());
        });

      /** Used by the user-facing Connect action, never to gate a project start. */
      const ready = (
        connectionKeys: ReadonlyArray<string>,
      ): Effect.Effect<void, AgentError> =>
        Effect.gen(function* () {
          for (const key of connectionKeys) {
            const record = yield* getRecord(key);
            if (record === undefined) {
              return yield* Effect.fail(
                agentError("not-found", `No connection "${key}"`),
              );
            }
            if (record.instance?.instance === undefined) {
              return yield* Effect.fail(
                agentError(
                  "upstream",
                  record.lastError ?? `Connection ${key} is not connected`,
                ),
              );
            }
            yield* record.instance.instance.ready.pipe(
              Effect.timeout("10 seconds"),
              Effect.mapError(() =>
                agentError("upstream", `Connection ${key} did not connect within 10s`),
              ),
            );
            const after = yield* getRecord(key);
            if (after?.status !== "connected") {
              yield* waitForConnected(key);
            }
          }
        });

      yield* Effect.addFinalizer(() => close());

      return {
        integrations,
        summaries,
        summary,
        require,
        create,
        update,
        remove,
        configure,
        connect,
        disconnect,
        startAuth,
        reconcile,
        permissions,
        reportShellPermission,
        request,
        optionValues,
        ready,
        close,
      };
    }),
  );
