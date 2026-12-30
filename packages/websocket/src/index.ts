import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { Socket, SocketServer } from "effect/socket";
import { webSocketServerKind, webSocketServerResource } from "./resource.ts";
export { ballastPackage } from "./catalog.ts";

export interface WebSocketServerHandle {
  readonly id: string;
  /** Runtime-only effect that obtains the bound Effect SocketServer service. */
  readonly server: Effect.Effect<SocketServer.SocketServer["Service"], never, Runtime>;
  /** Runtime-only effect that obtains the bound socket address. */
  readonly address: Effect.Effect<
    SocketServer.SocketServer["Service"]["address"],
    never,
    Runtime
  >;
  /** Run a handler for every client accepted by this server. */
  readonly run: <A, E, R>(
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<never, E | SocketServer.SocketServerError, R | Runtime>;
}

/** Declare a top-level WebSocket server resource; config supplies host/port. */
export const WebSocketServer = (
  id: string,
): Effect.Effect<WebSocketServerHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: webSocketServerKind, id }, webSocketServerResource);
    const key = resourceRuntimeKey<SocketServer.SocketServer["Service"]>(id);
    const server = Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key)));
    return {
      id,
      server,
      address: Effect.map(server, (service) => service.address),
      run: (handler) => Effect.flatMap(server, (service) => service.run(handler)),
    };
  });

