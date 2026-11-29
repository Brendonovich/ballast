import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import type { AgentError } from "@ballast/agent-protocol";
import {
  ConnectionRequestFailed,
  ConnectionUnavailable,
  connectionRequestError,
} from "@ballast/core";
import type {
  DriverHost,
  DriverInstance,
  DriverServices,
  DriverStartInput,
  IntegrationDriver,
} from "@ballast/integration-sdk";
import {
  WebSocketClientDriver,
  WebSocketServerDriver,
  layerNode,
} from "./driver/index.ts";
import type { WebSocketServerConnection } from "./driver/index.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const messageSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("binary"), base64: Schema.String }),
  Schema.Struct({ type: Schema.Literal("json"), value: Schema.Unknown }),
]);

const numberOf = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isInteger(value) ? value : undefined;
};

/** A declared ws:connect/ws:listen scope grants that address; `*` grants all. */
const allowed = (input: DriverStartInput, scope: string): boolean => {
  const scopes = input.requiredScopes;
  if (scopes.length === 0) return true;
  return scopes.includes("ws:connect:*") || scopes.includes("ws:listen:*") || scopes.includes(scope);
};

interface Listen {
  readonly slot: string;
  readonly host: string;
  readonly port: number;
  readonly path: string | undefined;
  readonly scope: string;
}

const parseListenScope = (
  scope: string,
): { host: string; port: number; path?: string } | undefined => {
  const match = /^ws:listen:([^:]+):(\d+)(\/.*)?$/.exec(scope);
  if (match === null) return undefined;
  const port = Number(match[2]);
  if (!Number.isInteger(port)) return undefined;
  const path = match[3];
  return {
    host: match[1] ?? "127.0.0.1",
    port,
    ...(path === undefined || path === "" ? {} : { path }),
  };
};

/**
 * One entry per bound slot that declares a server. A slot's declared
 * `ws:listen:` scope wins; the connection's port setting is the fallback for
 * a script that declared only `ws:listen:*`.
 */
const serverListens = (
  input: DriverStartInput,
): { readonly listens: ReadonlyArray<Listen>; readonly missing: ReadonlyArray<string> } => {
  const configuredPort = numberOf(input.values["port"]);
  const listens: Listen[] = [];
  const missing: string[] = [];
  for (const script of input.scripts) {
    for (const slot of new Set(script.slots)) {
      const declared = script.manifest.requests
        .filter(
          (request) =>
            request.integration === input.integration &&
            request.slot === slot &&
            request.request === "websocket/listen",
        )
        .flatMap((request) =>
          request.scopes.flatMap((scope) => {
            const parsed = parseListenScope(scope);
            return parsed === undefined
              ? []
              : [{ slot, host: parsed.host, port: parsed.port, path: parsed.path, scope }];
          }),
        );
      if (declared.length > 0) {
        listens.push(...declared);
        continue;
      }
      if (configuredPort === undefined) {
        missing.push(slot);
        continue;
      }
      listens.push({
        slot,
        host: "127.0.0.1",
        port: configuredPort,
        path: undefined,
        scope: "ws:listen:127.0.0.1:" + String(configuredPort),
      });
    }
  }
  return { listens, missing };
};

const startClient = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<DriverInstance, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const url = input.values["url"];
    if (url === undefined || url === "") {
      return yield* Effect.fail(
        agentError("invalid", "WebSocket " + input.connectionId + " needs a client URL in connection settings"),
      );
    }
    if (!allowed(input, "ws:connect:" + new URL(url).host)) {
      return yield* Effect.fail(
        agentError("unauthorized", "No running script allows " + input.connectionId + " to connect to " + url),
      );
    }
    const context = yield* Layer.build(layerNode);
    const driver = Context.get(context, WebSocketClientDriver);
    const connection = yield* driver.connect({ slot: input.slot, url }).pipe(
      Effect.mapError((error) => agentError("upstream", error.reason)),
    );
    yield* connection.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event._tag === "open") return host.publish("websocket/open", event.open);
          if (event._tag === "close") return host.publish("websocket/close", event.close);
          return host.publish("websocket/message", event.message);
        }),
      ),
      Effect.forkScoped,
    );
    yield* connection.statusChanges.pipe(
      Stream.runForEach((status) =>
        host.patch({
          status:
            status === "open"
              ? "connected"
              : status === "error"
                ? "error"
                : status === "closed"
                  ? "disconnected"
                  : "connecting",
          detail: status,
          ...(status === "open" ? { lastConnectedAt: Date.now(), lastError: null } : {}),
        }),
      ),
      Effect.forkScoped,
    );
    yield* host.patch({ status: "connecting", lastError: null });
    const instance: DriverInstance = {
      ready: Effect.void,
      request: (request, requestInput) =>
        Effect.gen(function* () {
          if (request === "websocket/connect") return {};
          if (request === "websocket/send") {
            const message = Schema.decodeUnknownSync(messageSchema)(requestInput);
            yield* connection.send(message).pipe(
              Effect.mapError((error) =>
                connectionRequestError({
                  integration: input.integration,
                  slot: input.slot,
                  connectionId: input.connectionId,
                  message: error.reason,
                }),
              ),
            );
            return {};
          }
          return yield* Effect.fail(
            new ConnectionRequestFailed({
              integration: input.integration,
              slot: input.slot,
              connectionId: input.connectionId,
              message: 'Unknown WebSocket client request "' + request + '"',
            }),
          );
        }),
    };
    return instance;
  });

const startServer = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<DriverInstance, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const { listens, missing } = serverListens(input);
    if (missing.length > 0) {
      return yield* Effect.fail(
        agentError(
          "invalid",
          "WebSocket " + input.connectionId + " needs a port for " + missing.join(", ") +
            ": declare one in the script or set one in connection settings",
        ),
      );
    }
    if (listens.length === 0) {
      // Manually connected with nothing bound: wait quietly for a script.
      yield* host.patch({ status: "disconnected", lastError: null, nextRetryAt: null, detail: null });
      return {
        ready: Effect.void,
        request: () =>
          Effect.fail(
            new ConnectionUnavailable({
              integration: input.integration,
              slot: input.slot,
              connectionId: input.connectionId,
              message: "WebSocket " + input.connectionId + " has no running script listening on a port",
            }),
          ),
      };
    }

    // Slots that declare the same address share one listener.
    const grouped = new Map<string, { listen: Listen; slots: ReadonlyArray<string> }>();
    for (const listen of listens) {
      const key = listen.host + ":" + listen.port + (listen.path ?? "");
      const existing = grouped.get(key);
      if (existing === undefined) grouped.set(key, { listen, slots: [listen.slot] });
      else if (!existing.slots.includes(listen.slot)) {
        grouped.set(key, { ...existing, slots: [...existing.slots, listen.slot] });
      }
    }

    const context = yield* Layer.build(layerNode);
    const driver = Context.get(context, WebSocketServerDriver);
    const servers = new Map<string, WebSocketServerConnection>();
    const addresses: string[] = [];
    const running = yield* Ref.make(new Set<string>());
    for (const group of grouped.values()) {
      const { listen } = group;
      if (!allowed(input, listen.scope)) {
        return yield* Effect.fail(
          agentError(
            "unauthorized",
            "No running script allows " + input.connectionId + " to listen on " +
              listen.host + ":" + listen.port + (listen.path ?? ""),
          ),
        );
      }
      const connection = yield* driver
        .listen({
          slot: input.slot,
          host: listen.host,
          port: listen.port,
          ...(listen.path === undefined ? {} : { path: listen.path }),
        })
        .pipe(Effect.mapError((error) => agentError("upstream", error.reason)));
      for (const slot of group.slots) servers.set(slot, connection);
      const address = listen.host + ":" + connection.address.port + (listen.path ?? "");
      addresses.push(address);
      yield* Ref.update(running, (current) => new Set(current).add(address));
      const owner = group.slots[0] ?? input.slot;
      yield* connection.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event._tag === "client_connected") {
              return host.publish("websocket/server/client.connected", event.client, { slot: owner });
            }
            if (event._tag === "client_disconnected") {
              return host.publish("websocket/server/client.disconnected", event.client, { slot: owner });
            }
            return host.publish("websocket/server/message", event.message, { slot: owner });
          }),
        ),
        Effect.forkScoped,
      );
      yield* connection.statusChanges.pipe(
        Stream.runForEach((status) => {
          if (status !== "closed") return Effect.void;
          return Effect.gen(function* () {
            const remaining = yield* Ref.modify(running, (current) => {
              const next = new Set(current);
              next.delete(address);
              return [next, next];
            });
            if (remaining.size > 0) return;
            yield* host.patch({
              status: "disconnected",
              lastError: "WebSocket listeners closed",
              detail: addresses.join(", "),
            });
          });
        }),
        Effect.forkScoped,
      );
    }
    yield* host.patch({
      status: "connected",
      lastConnectedAt: Date.now(),
      detail: addresses.join(", "),
      lastError: null,
      nextRetryAt: null,
    });
    const requestFor = (slot: string | undefined): Effect.Effect<WebSocketServerConnection, ConnectionUnavailable> => {
      const server = servers.get(slot ?? input.slot);
      return server === undefined
        ? Effect.fail(
            new ConnectionUnavailable({
              integration: input.integration,
              slot: input.slot,
              connectionId: input.connectionId,
              message: "WebSocket " + input.connectionId + " is not listening for slot " + (slot ?? input.slot),
            }),
          )
        : Effect.succeed(server);
    };
    const instance: DriverInstance = {
      ready: Effect.void,
      request: (request, requestInput, slot) =>
        Effect.gen(function* () {
          const server = yield* requestFor(slot);
          const failed = (reason: string) =>
            connectionRequestError({
              integration: input.integration,
              slot: input.slot,
              connectionId: input.connectionId,
              message: reason,
            });
          if (request === "websocket/sendToClient") {
            const value = Schema.decodeUnknownSync(
              Schema.Struct({ clientId: Schema.String, message: messageSchema }),
            )(requestInput);
            yield* server.sendToClient(value.clientId, value.message).pipe(
              Effect.mapError((error) => failed(error.reason)),
            );
            return {};
          }
          if (request === "websocket/broadcast") {
            const message = Schema.decodeUnknownSync(messageSchema)(requestInput);
            return yield* server.broadcast(message).pipe(
              Effect.mapError((error) => failed(error.reason)),
            );
          }
          return yield* Effect.fail(
            new ConnectionRequestFailed({
              integration: input.integration,
              slot: input.slot,
              connectionId: input.connectionId,
              message: 'Unknown WebSocket server request "' + request + '"',
            }),
          );
        }),
    };
    return instance;
  });

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  "websocket-client": {
    configured: ({ values, secrets }) => ((values["url"] ?? secrets["url"] ?? "").length > 0),
    start: startClient,
  },
  "websocket-server": {
    start: startServer,
  },
};
