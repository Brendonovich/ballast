import { NodeSocketServer, NodeWS } from "@effect/platform-node";
import { Effect, Layer, Option } from "effect";
import * as NetAddress from "effect/net/NetAddress";
import { Socket, SocketServer } from "effect/socket";
import type { RunObserver, SocketMessageInfo } from "./observer.ts";

const encoder = new TextEncoder();
const previewLimit = 200;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const previewText = (text: string): string | undefined => {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  return normalized.length > previewLimit
    ? normalized.slice(0, previewLimit) + "…"
    : normalized;
};

const describeMessage = (
  data: unknown,
): Pick<SocketMessageInfo, "kind" | "bytes" | "preview"> => {
  if (typeof data === "string") {
    const preview = previewText(data);
    return {
      kind: "text",
      bytes: encoder.encode(data).byteLength,
      ...(preview === undefined ? {} : { preview }),
    };
  }
  if (data instanceof ArrayBuffer) {
    return { kind: "binary", bytes: data.byteLength };
  }
  if (ArrayBuffer.isView(data)) {
    return { kind: "binary", bytes: data.byteLength };
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return { kind: "binary", bytes: data.size };
  }
  return { kind: "binary", bytes: 0 };
};

const protocolsOf = (
  options: Socket.WebSocketConstructorOptions | undefined,
): ReadonlyArray<string> | undefined => {
  if (typeof options === "string") return [options];
  if (Array.isArray(options)) return options;
  if (options !== undefined && typeof options === "object" && "protocols" in options) {
    const protocols = (options as { readonly protocols?: unknown }).protocols;
    if (typeof protocols === "string") return [protocols];
    if (Array.isArray(protocols)) {
      return protocols.filter((item): item is string => typeof item === "string");
    }
  }
  return undefined;
};

const makeObservedConstructor = (
  base: Socket.WebSocketConstructor["Service"],
  observer: RunObserver | undefined,
): Socket.WebSocketConstructor["Service"] => {
  const declared = new Set<string>();
  let connectionSequence = 0;

  return (url, options) => {
    const id = `ws:${url}`;
    if (!declared.has(id)) {
      declared.add(id);
      const protocols = protocolsOf(options);
      observer?.webSocketsDeclared?.([
        {
          id,
          url,
          ...(protocols === undefined ? {} : { protocols }),
        },
      ]);
    }
    const connectionId = String(++connectionSequence);
    observer?.webSocketChanged?.(id, "connecting");

    let target: Socket.WebSocketLike;
    try {
      target = base(url, options);
    } catch (error) {
      observer?.webSocketChanged?.(id, "failed", errorMessage(error));
      throw error;
    }

    let failure: string | undefined;
    const events = target as unknown as {
      readonly readyState?: number;
      readonly addEventListener?: (
        type: string,
        listener: (event: Socket.WebSocketEvent) => void,
        options?: unknown,
      ) => void;
    };
    if (typeof events.addEventListener === "function") {
      events.addEventListener("open", () => {
        observer?.webSocketChanged?.(id, "connected");
      });
      events.addEventListener("message", (event) => {
        const descriptor = describeMessage((event as { readonly data?: unknown }).data);
        observer?.webSocketMessage?.(id, {
          connectionId,
          direction: "inbound",
          ...descriptor,
        });
      });
      events.addEventListener("error", (event) => {
        const record = event as { readonly error?: unknown; readonly message?: unknown };
        failure = errorMessage(record.error ?? record.message ?? "WebSocket error");
        observer?.webSocketChanged?.(id, "failed", failure);
      });
      events.addEventListener("close", (event) => {
        if (failure !== undefined) {
          observer?.webSocketChanged?.(id, "failed", failure);
          return;
        }
        const code = typeof event.code === "number" ? event.code : undefined;
        const reason =
          typeof event.reason === "string" && event.reason.length > 0
            ? ` ${event.reason}`
            : "";
        const detail = code === undefined ? undefined : `code ${code}${reason}`;
        observer?.webSocketChanged?.(id, "disconnected", detail);
      });
      if (events.readyState === 1) {
        observer?.webSocketChanged?.(id, "connected");
      }
    }

    return new Proxy(target, {
      get(t, property) {
        if (property === "send") {
          return (data: string | Uint8Array) => {
            const result = (t as unknown as { send: (data: string | Uint8Array) => void }).send(
              data,
            );
            observer?.webSocketMessage?.(id, {
              connectionId,
              direction: "outbound",
              ...describeMessage(data),
            });
            return result;
          };
        }
        const value = Reflect.get(t, property, t);
        if (typeof value === "function") return value.bind(t);
        return value;
      },
      set(t, property, value) {
        return Reflect.set(t, property, value, t);
      },
      has(t, property) {
        return Reflect.has(t, property);
      },
    });
  };
};

/** Runtime service layer that constructs WebSockets through an observer. */
export const makeObservedWebSocketConstructorLayer = (
  observer: RunObserver | undefined,
): Layer.Layer<Socket.WebSocketConstructor> =>
  Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const base = yield* Socket.WebSocketConstructor;
      return makeObservedConstructor(base, observer);
    }),
  ).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));

const trackSocket = (
  socket: Socket.Socket,
  report: (direction: "inbound" | "outbound", data: unknown) => void,
): Socket.Socket => {
  const reader = Effect.map(socket.reader, (base) => ({
    pull: Effect.tap(base.pull, (batch) =>
      Effect.sync(() => {
        for (const item of batch) report("inbound", item);
      }),
    ),
    upgrade: (options?: Socket.TlsUpgradeOptions) => base.upgrade(options),
  }));
  const writer = Effect.map(socket.writer, (base) => ({
    write: (chunk: Uint8Array | string | Socket.CloseEvent) =>
      Effect.suspend(() => {
        if (!Socket.isCloseEvent(chunk)) report("outbound", chunk);
        return base.write(chunk);
      }),
    writeAll: (chunks: ReadonlyArray<Uint8Array | string>) =>
      Effect.suspend(() => {
        for (const chunk of chunks) report("outbound", chunk);
        return base.writeAll(chunks as Parameters<typeof base.writeAll>[0]);
      }),
  }));
  return Socket.make({ reader, writer });
};

const formatAddress = (address: SocketServer.SocketServer["Service"]["address"]): string => {
  try {
    return NetAddress.formatSocketAddress(address);
  } catch {
    return String(address);
  }
};

const isSocketServerService = (
  value: unknown,
): value is SocketServer.SocketServer["Service"] =>
  typeof value === "object" &&
  value !== null &&
  "address" in value &&
  "run" in value &&
  typeof (value as { readonly run?: unknown }).run === "function";

/** Wrap a resource capability when it is a SocketServer service. */
export const observeSocketServerCapability = (
  capability: unknown,
  observer: RunObserver | undefined,
  resourceId: string,
): unknown => {
  if (!isSocketServerService(capability) || observer === undefined) return capability;
  const address = formatAddress(capability.address);
  observer.serverListening?.(resourceId, address);
  let clientSequence = 0;

  return SocketServer.SocketServer.of({
    address: capability.address,
    run: (handler) =>
      capability.run((socket) =>
        Effect.gen(function* () {
          const clientId = `client-${++clientSequence}`;
          const incomingRequest = yield* Effect.serviceOption(
            NodeSocketServer.IncomingMessage,
          );
          const request = Option.getOrUndefined(incomingRequest);
          const remoteAddress = request?.socket.remoteAddress;
          const remotePort = request?.socket.remotePort;
          const remote =
            remoteAddress === undefined
              ? undefined
              : remotePort === undefined
                ? remoteAddress
                : `${remoteAddress}:${remotePort}`;
          const path = request?.url;
          observer.serverClientConnected?.(resourceId, {
            id: clientId,
            ...(remote === undefined ? {} : { remote }),
            ...(path === undefined ? {} : { path }),
          });
          const tracked = trackSocket(socket, (direction, data) => {
            observer.serverMessage?.(resourceId, {
              connectionId: clientId,
              direction,
              ...describeMessage(data),
            });
          });
          return yield* handler(tracked).pipe(
            Effect.onExit(() =>
              Effect.sync(() => {
                observer.serverClientDisconnected?.(resourceId, clientId);
              }),
            ),
          );
        }),
      ),
  });
};
