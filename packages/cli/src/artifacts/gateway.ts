import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { MessagePort } from "node:worker_threads";
import { dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { RequestId } from "effect/rpc/RpcMessage";
import { WebSocket, WebSocketServer } from "ws";
import {
  isArtifactWorkerMessage,
  type ApiManifest,
  type ArtifactHost,
  type ArtifactManifest,
  type ArtifactHostMessage,
  type Manifest,
  type StoreManifest,
} from "@ballast/core";
import { ArtifactMetadata } from "@ballast/artifact/protocol";
import { decodeClientMessage } from "@ballast/artifact/wire";
import {
  artifactContentSecurityPolicy,
  artifactGatewayBindHost,
  artifactOriginFromEnv,
  artifactProjectId,
  artifactPageUrl,
  artifactStableToken,
  ensureArtifactSecret,
  verifyArtifactStableToken,
} from "./url.ts";
import { artifactDirectory } from "./bundle.ts";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const RESERVED = new Set(ArtifactMetadata.requests.keys());

export interface ArtifactLogLine {
  readonly at: number;
  readonly level: "debug" | "info" | "warning" | "error";
  readonly message: string;
  readonly unitName?: string;
  readonly unitKind?: string;
}

export interface ArtifactProjectEvent {
  readonly at: number;
  readonly event: string;
  readonly unitName?: string;
  readonly payload?: unknown;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const error = (reason: string, message: string) => ({
  _tag: "ArtifactError",
  reason,
  message,
});

export interface ArtifactGatewayOptions {
  readonly projectRoot: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly entry: string;
  readonly manifest: Manifest;
  /** Host side of the MessageChannel whose other end is passed to runScript. */
  readonly apiPort: MessagePort;
  readonly host?: string | undefined;
  readonly trustedOrigins?: ReadonlyArray<string> | undefined;
  readonly onRequest?: ((entry: ArtifactRequestLogEntry) => void) | undefined;
}

export interface ArtifactRequestLogEntry {
  readonly at: number;
  readonly artifact?: string;
  readonly channel: "api" | "metadata";
  readonly procedure: string;
  readonly payload: unknown;
}

export interface ArtifactGateway {
  readonly url: string;
  readonly port: number;
  readonly host: ArtifactHost;
  readonly requestLogPath: string;
  readonly pageUrl: (artifact: string, transparent?: boolean) => string;
  readonly recordLog: (line: Omit<ArtifactLogLine, "at"> & { readonly at?: number }) => void;
  readonly recordEvent: (event: Omit<ArtifactProjectEvent, "at"> & { readonly at?: number }) => void;
  readonly setRequestListener: (
    listener: ((entry: ArtifactRequestLogEntry) => void) | undefined,
  ) => void;
  readonly close: () => Promise<void>;
}

export const startArtifactGateway = async (
  options: ArtifactGatewayOptions,
): Promise<ArtifactGateway> => {
  const projectRoot = resolve(options.projectRoot);
  const projectId = options.projectId ?? artifactProjectId(projectRoot);
  const projectName = options.projectName ?? projectId;
  const secret = await ensureArtifactSecret(projectRoot);
  const stableToken = artifactStableToken(secret, projectId);
  const configured = artifactOriginFromEnv();
  const startedAt = Date.now();
  const requestLogPath = join(projectRoot, ".ballast", "logs", "artifact-requests.jsonl");
  mkdirSync(dirname(requestLogPath), { recursive: true, mode: 0o700 });
  let requestListener = options.onRequest;
  const recordRequest = (
    artifact: string | undefined,
    channel: ArtifactRequestLogEntry["channel"],
    procedure: string,
    payload: unknown,
  ): void => {
    const entry: ArtifactRequestLogEntry = {
      at: Date.now(),
      ...(artifact === undefined ? {} : { artifact }),
      channel,
      procedure,
      payload: payload ?? null,
    };
    try {
      appendFileSync(requestLogPath, JSON.stringify(entry) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Request logging is diagnostic; never fail an RPC because of it.
    }
    try {
      requestListener?.(entry);
    } catch {
      // Observers are optional and must not break RPC handling.
    }
  };

  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  const logs: ArtifactLogLine[] = [];
  const events: ArtifactProjectEvent[] = [];
  const streamCleanups = new Map<string, () => void>();
  const pendingWorker = new Map<
    string,
    { readonly socket: WebSocket; readonly clientId: string | number; readonly port: MessagePort }
  >();
  const clientToWorker = new Map<
    string,
    { readonly workerId: string; readonly port: MessagePort }
  >();
  let nextWorkerRequest = 1;
  let closed = false;

  const listening = await new Promise<number>((resolvePromise, reject) => {
    const onError = (cause: Error) => {
      reject(
        new Error(
          "The artifact gateway could not bind " +
            configured.origin +
            ": " +
            cause.message +
            ". Stable artifact URLs need that port; stop the other process or set BALLAST_ARTIFACT_PORT.",
        ),
      );
    };
    server.once("error", onError);
    server.listen(configured.port, artifactGatewayBindHost(options.host), () => {
      server.off("error", onError);
      const address = server.address();
      resolvePromise(
        typeof address === "object" && address !== null ? address.port : configured.port,
      );
    });
  });
  const url = "http://127.0.0.1:" + String(listening);

  const push = (socket: WebSocket, message: unknown): void => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const fail = (socket: WebSocket, id: string | number, value: ReturnType<typeof error>): void => {
    push(socket, {
      _tag: "Exit",
      requestId: id,
      exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: value }] },
    });
  };

  const succeed = (socket: WebSocket, id: string | number, value: unknown): void => {
    push(socket, {
      _tag: "Exit",
      requestId: id,
      exit: { _tag: "Success", value },
    });
  };

  const sendChunk = (socket: WebSocket, id: string | number, value: unknown): void => {
    push(socket, { _tag: "Chunk", requestId: id, values: [value] });
  };

  let nextSocketId = 1;
  const socketIds = new WeakMap<WebSocket, number>();
  const socketId = (socket: WebSocket): number => {
    let id = socketIds.get(socket);
    if (id === undefined) {
      id = nextSocketId++;
      socketIds.set(socket, id);
    }
    return id;
  };
  const keyFor = (socket: WebSocket, id: string | number): string =>
    String(socketId(socket)) + ":" + String(id);

  const meta = (): {
    readonly artifacts: ReadonlyArray<ArtifactManifest>;
    readonly api?: ApiManifest;
    readonly stores: ReadonlyArray<StoreManifest>;
  } => ({
    artifacts: options.manifest.artifacts ?? [],
    ...(options.manifest.api === undefined ? {} : { api: options.manifest.api }),
    stores: options.manifest.stores ?? [],
  });

  const units = () => {
    const list: Array<{
      kind: string;
      name: string;
      status?: string;
      source?: { file: string; line: number; column: number };
    }> = [];
    for (const declaration of options.manifest.declarations) {
      list.push({ kind: declaration.kind, name: declaration.id, status: "connected" });
    }
    for (const artifact of meta().artifacts) {
      list.push({
        kind: "artifact",
        name: artifact.name,
        ...(artifact.source === undefined ? {} : { source: artifact.source }),
      });
    }
    if (meta().api !== undefined) {
      list.push({ kind: "api", name: "api" });
    }
    for (const store of meta().stores) {
      list.push({
        kind: "store",
        name: store.name,
        ...(store.source === undefined ? {} : { source: store.source }),
      });
    }
    return list;
  };

  const addStream = (
    socket: WebSocket,
    id: string | number,
    cleanup: () => void,
  ): void => {
    const key = keyFor(socket, id);
    streamCleanups.set(key, cleanup);
  };

  const clearStream = (socket: WebSocket, id: string | number): void => {
    const key = keyFor(socket, id);
    const cleanup = streamCleanups.get(key);
    if (cleanup !== undefined) {
      streamCleanups.delete(key);
      cleanup();
    }
  };

  const handleMetadata = (
    tag: string,
    payload: unknown,
    socket: WebSocket,
    id: string | number,
  ): void => {
    switch (tag) {
      case "Project": {
        succeed(socket, id, {
          id: projectId,
          name: projectName,
          entry: options.entry,
          status: "running",
          generation: 1,
          startedAt,
        });
        return;
      }
      case "Units": {
        succeed(socket, id, units());
        return;
      }
      case "Params": {
        succeed(socket, id, []);
        return;
      }
      case "Timers": {
        succeed(socket, id, []);
        return;
      }
      case "Workflows": {
        succeed(socket, id, []);
        return;
      }
      case "EventHistory": {
        const value = isRecord(payload) ? payload : {};
        const subscription = value["subscription"];
        if (typeof subscription !== "string" || subscription === "") {
          fail(socket, id, error("invalid", "EventHistory requires a subscription name"));
          return;
        }
        succeed(socket, id, { subscription, entries: [] });
        return;
      }
      case "SetParam": {
        fail(socket, id, error("invalid", "Params are not supported in this runner"));
        return;
      }
      case "CancelTimer": {
        fail(socket, id, error("not-found", "Timers are not supported in this runner"));
        return;
      }
      case "Logs": {
        const value = isRecord(payload) ? payload : {};
        const unit = typeof value["unit"] === "string" ? value["unit"] : undefined;
        const kind = typeof value["kind"] === "string" ? value["kind"] : undefined;
        const limit =
          typeof value["limit"] === "number" && Number.isFinite(value["limit"])
            ? Math.max(0, Math.trunc(value["limit"]))
            : undefined;
        const matches = (line: ArtifactLogLine): boolean =>
          (unit === undefined || line.unitName === unit) &&
          (kind === undefined || line.unitKind === kind);
        const existing = logs.filter(matches);
        const initial = limit === undefined ? existing : existing.slice(-limit);
        for (const line of initial) sendChunk(socket, id, line);
        let active = true;
        const listener = (line: ArtifactLogLine) => {
          if (active && matches(line)) sendChunk(socket, id, line);
        };
        logListeners.add(listener);
        addStream(socket, id, () => {
          active = false;
          logListeners.delete(listener);
        });
        return;
      }
      case "Events": {
        const value = isRecord(payload) ? payload : {};
        const unit = typeof value["unit"] === "string" ? value["unit"] : undefined;
        const kind = typeof value["kind"] === "string" ? value["kind"] : undefined;
        const matches = (event: ArtifactProjectEvent): boolean =>
          (unit === undefined || event.unitName === unit) &&
          (kind === undefined || event.event === kind);
        for (const event of events.filter(matches)) sendChunk(socket, id, event);
        let active = true;
        const listener = (event: ArtifactProjectEvent) => {
          if (active && matches(event)) sendChunk(socket, id, event);
        };
        eventListeners.add(listener);
        addStream(socket, id, () => {
          active = false;
          eventListeners.delete(listener);
        });
        return;
      }
      default:
        fail(socket, id, error("not-found", "Unknown metadata procedure " + tag));
    }
  };

  const logListeners = new Set<(line: ArtifactLogLine) => void>();
  const eventListeners = new Set<(event: ArtifactProjectEvent) => void>();

  const recordLog = (line: Omit<ArtifactLogLine, "at"> & { readonly at?: number }): void => {
    const full: ArtifactLogLine = { at: line.at ?? Date.now(), ...line };
    logs.push(full);
    if (logs.length > 2000) logs.shift();
    for (const listener of logListeners) listener(full);
  };

  const recordEvent = (
    event: Omit<ArtifactProjectEvent, "at"> & { readonly at?: number },
  ): void => {
    const full: ArtifactProjectEvent = { at: event.at ?? Date.now(), ...event };
    events.push(full);
    if (events.length > 2000) events.shift();
    for (const listener of eventListeners) listener(full);
  };

  const ensureWorkerListener = (port: MessagePort): void => {
    if (workerListener !== undefined) return;
    const listener = (message: unknown) => {
      if (!isArtifactWorkerMessage(message)) return;
      const frame = message.frame;
      if (frame._tag === "Chunk") {
        const pending = pendingWorker.get(String(frame.requestId));
        if (pending === undefined) return;
        push(pending.socket, {
          _tag: "Chunk",
          requestId: pending.clientId,
          values: frame.values,
        });
        return;
      }
      if (frame._tag === "Exit") {
        const pending = pendingWorker.get(String(frame.requestId));
        if (pending === undefined) return;
        pendingWorker.delete(String(frame.requestId));
        push(pending.socket, {
          _tag: "Exit",
          requestId: pending.clientId,
          exit: frame.exit,
        });
        return;
      }
      if (frame._tag === "Defect") {
        // Effect RPC defects have no request id; fail every pending request on
        // this socket so clients do not hang.
        for (const [workerId, pending] of pendingWorker) {
          if (pending.port !== port) continue;
          pendingWorker.delete(workerId);
          fail(pending.socket, pending.clientId, error("internal", "The project API failed"));
        }
      }
    };
    port.on("message", listener);
    workerListener = listener;
    port.once("close", () => {
      port.off("message", listener);
      workerListener = undefined;
      for (const [workerId, pending] of pendingWorker) {
        if (pending.port !== port) continue;
        pendingWorker.delete(workerId);
        fail(
          pending.socket,
          pending.clientId,
          error("reloading", "The project runner stopped; reconnect the artifact"),
        );
      }
    });
  };
  let workerListener: ((message: unknown) => void) | undefined;

  const forwardCustom = (
    socket: WebSocket,
    message: { readonly id: string | number; readonly tag: string; readonly payload: unknown },
  ): void => {
    const procedure = meta().api?.procedures.find((candidate) => candidate.name === message.tag);
    if (procedure === undefined) {
      fail(socket, message.id, error("not-found", "No project API procedure " + message.tag));
      return;
    }
    const port = options.apiPort;
    ensureWorkerListener(port);
    const workerId = String(nextWorkerRequest++);
    pendingWorker.set(workerId, { socket, clientId: message.id, port });
    clientToWorker.set(keyFor(socket, message.id), { workerId, port });
    const frame: ArtifactHostMessage = {
      kind: "artifact",
      frame: {
        _tag: "Request",
        id: workerId,
        tag: message.tag,
        payload: message.payload,
        headers: [],
      },
    };
    port.postMessage(frame);
  };

  const interruptWorker = (socket: WebSocket, id: string | number): void => {
    const key = keyFor(socket, id);
    const pending = clientToWorker.get(key);
    if (pending === undefined) return;
    clientToWorker.delete(key);
    pendingWorker.delete(pending.workerId);
    pending.port.postMessage({
      kind: "artifact",
      frame: { _tag: "Interrupt", requestId: RequestId(pending.workerId) },
    } satisfies ArtifactHostMessage);
  };

  const onConnection = (
    socket: WebSocket,
    channel: "api" | "metadata",
    artifact: string | undefined,
  ): void => {
    sockets.add(socket);
    socket.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof data === "string" ? data : data.toString());
      } catch {
        socket.close(1003, "invalid JSON");
        return;
      }
      let message;
      try {
        message = decodeClientMessage(parsed);
      } catch {
        socket.close(1003, "invalid RPC message");
        return;
      }
      if (message._tag === "Interrupt") {
        if (channel === "metadata") {
          clearStream(socket, message.requestId);
        } else {
          interruptWorker(socket, message.requestId);
        }
        return;
      }
      if (message._tag !== "Request") return;
      recordRequest(artifact, channel, message.tag, message.payload);
      if (channel === "metadata") {
        if (!RESERVED.has(message.tag)) {
          fail(socket, message.id, error("not-found", "Unknown metadata procedure " + message.tag));
          return;
        }
        handleMetadata(message.tag, message.payload, socket, message.id);
        return;
      }
      forwardCustom(socket, message);
    });
    socket.on("close", () => {
      for (const stream of streamCleanups.keys()) {
        if (stream.startsWith(String(socketId(socket)) + ":")) {
          clearStream(socket, stream.split(":")[1]!);
        }
      }
      for (const [key, pending] of clientToWorker) {
        if (!key.startsWith(String(socketId(socket)) + ":")) continue;
        clientToWorker.delete(key);
        pendingWorker.delete(pending.workerId);
        pending.port.postMessage({
          kind: "artifact",
          frame: { _tag: "Interrupt", requestId: RequestId(pending.workerId) },
        } satisfies ArtifactHostMessage);
      }
      sockets.delete(socket);
    });
    socket.on("error", () => {
      sockets.delete(socket);
    });
  };

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      try {
        const requestUrl = new URL(request.url ?? "/", url);
        const token = requestUrl.searchParams.get("token");
        const valid =
          token !== null &&
          verifyArtifactStableToken(token, secret) &&
          token === stableToken;
        const channel =
          requestUrl.pathname === "/rpc"
            ? "api"
            : requestUrl.pathname === "/metadata"
              ? "metadata"
              : undefined;
        if (channel === undefined || !valid) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        const requestedArtifact = requestUrl.searchParams.get("artifact");
        const declaredArtifacts = options.manifest.artifacts ?? [];
        const artifact =
          requestedArtifact !== null &&
          declaredArtifacts.some((item) => item.name === requestedArtifact)
            ? requestedArtifact
            : declaredArtifacts.length === 1
              ? declaredArtifacts[0]?.name
              : undefined;
        wss.handleUpgrade(request, socket, head, (webSocket) => {
          onConnection(webSocket, channel, artifact);
        });
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
      }
    })();
  });

  server.on("request", (request, response) => {
    void (async () => {
      const requestUrl = new URL(request.url ?? "/", url);
      if (requestUrl.pathname === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      const prefix = "/a/";
      if (!requestUrl.pathname.startsWith(prefix)) {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("not found");
        return;
      }
      const rest = requestUrl.pathname.slice(prefix.length);
      const segments = rest.split("/");
      const tokenSegment = segments[0];
      const artifactSegment = segments[1];
      if (
        tokenSegment === undefined ||
        tokenSegment === "" ||
        artifactSegment === undefined ||
        artifactSegment === ""
      ) {
        response.writeHead(401, { "content-type": "text/plain" });
        response.end("missing artifact token or name");
        return;
      }
      const token = decodeURIComponent(tokenSegment);
      const artifactName = decodeURIComponent(artifactSegment);
      if (!verifyArtifactStableToken(token, secret) || token !== stableToken) {
        response.writeHead(401, { "content-type": "text/plain" });
        response.end("invalid or expired artifact token");
        return;
      }
      const root = artifactDirectory(projectRoot, artifactName);
      try {
        await readFile(join(root, "index.html"));
      } catch {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("artifact is not built");
        return;
      }
      const requestedRaw = segments.slice(2).join("/") === "" ? "index.html" : segments.slice(2).join("/");
      const requested = decodeURIComponent(requestedRaw);
      const normalized = normalize(requested).replace(/^(\.\.[/\\])+/, "");
      const file = resolve(root, normalized);
      const inside = relative(resolve(root), file);
      if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
        response.writeHead(403, { "content-type": "text/plain" });
        response.end("forbidden");
        return;
      }
      let body: Buffer;
      try {
        body = await readFile(file);
      } catch {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("not found");
        return;
      }
      const headers: Record<string, string> = {
        "content-type":
          CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-security-policy": artifactContentSecurityPolicy(listening, {
          host: options.host,
          trustedOrigins: options.trustedOrigins,
        }),
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      };
      response.writeHead(200, headers);
      response.end(body);
    })().catch((cause: unknown) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(cause instanceof Error ? cause.message : String(cause));
    });
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const cleanup of streamCleanups.values()) cleanup();
    streamCleanups.clear();
    for (const socket of sockets) socket.close();
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
    if (workerListener !== undefined) {
      options.apiPort.off("message", workerListener);
      workerListener = undefined;
    }
    options.apiPort.close();
  };

  const host: ArtifactHost = {
    origin: url,
    stableToken,
  };

  return {
    url,
    port: listening,
    host,
    requestLogPath,
    pageUrl: (artifact, transparent = false) =>
      artifactPageUrl(url, stableToken, artifact, transparent),
    recordLog,
    recordEvent,
    setRequestListener: (listener) => {
      requestListener = listener;
    },
    close,
  };
};
