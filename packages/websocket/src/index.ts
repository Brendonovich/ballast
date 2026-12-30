import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import { Effect } from "effect";
import type { Socket, SocketServer } from "effect/socket";
import { webSocketServerKind, webSocketServerResource } from "./resource.ts";
export { ballastPackage } from "./catalog.ts";

/** Plain WebSocket server API with no Ballast requirement. */
export interface WebSocketServerApi {
  readonly server: SocketServer.SocketServer["Service"];
  readonly address: SocketServer.SocketServer["Service"]["address"];
  /** Run a handler for every client accepted by this server. */
  readonly run: <A, E, R>(
    handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<never, E | SocketServer.SocketServerError, R>;
}

export interface WebSocketServerHandle {
  readonly id: string;
  /** Runtime-only effect that resolves the plain WebSocket server API. */
  readonly handle: Effect.Effect<WebSocketServerApi, never, Runtime>;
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
    const handle: Effect.Effect<WebSocketServerApi, never, Runtime> = Effect.map(
      server,
      (service) => ({
        server: service,
        address: service.address,
        run: (handler) => service.run(handler),
      }),
    );
    return {
      id,
      handle,
      server,
      address: Effect.map(handle, (api) => api.address),
      run: (handler) => Effect.flatMap(handle, (api) => api.run(handler)),
    };
  });
