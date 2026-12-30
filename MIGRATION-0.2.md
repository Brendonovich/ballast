# Migrating from Ballast 2 0.1.x to 0.2.0

0.2.0 is an additive release: existing OBS, Sceneify, Twitch, OAuth and artifact
scripts keep working as-is. It adds runtime-observed Effect sockets and a
first-class WebSocket server resource, and tightens the script capability lint.

## What changed

- **New package:** `@ballast/websocket` (published to JSR at 0.2.0).
- **WebSocket server resource:** declare a server at the top level with
  `WebSocket.WebSocketServer("echo")`. Its config lives under `"echo"` with
  `host?` and `port`, and the handle exposes `.run(handler)`, `.server` and
  `.address`. No layer wiring or platform imports are needed.
- **Runtime-provided socket constructor:** scripts can use Effect's
  `Socket.makeWebSocket(url, options?)` or `Socket.layerWebSocket(...)`
  directly. The runtime provides an observed `Socket.WebSocketConstructor` to
  handlers, subscriptions, resource connects and `Ballast.layer` layers.
- **Observability:**
  - Client WebSockets appear in the TUI `WEBSOCKETS` section with connection
    status and inbound/outbound message metadata (direction, text/binary, byte
    size, text preview).
  - WebSocket server resources appear under `RESOURCES`; their pane shows the
    bound address, active client count, client connect/disconnect events and
    per-client message metadata. There is no separate `SERVERS` section.
  - `RunObserver` gained `webSocketsDeclared`, `webSocketChanged`,
    `webSocketMessage`, `serverListening`, `serverClientConnected`,
    `serverClientDisconnected` and `serverMessage`, plus `webSocketPaneKey`.
- **Lint tightening for script source:**
  - `@effect/platform*` imports (including `@effect/platform-node`) are now
    rejected in scripts; the runtime provides the platform layers.
  - `WebSocket`/`WebSocketStream` globals, `ws`/`ws/*` imports and raw Node
    socket modules are rejected; use `effect/socket`'s `Socket` / `SocketServer`
    and `@ballast/websocket`'s `WebSocketServer` resource.
  - Dependency code in `node_modules` is not linted.
- **SDK/CLI packaging:** `@ballast/websocket` and its internal platform
  dependencies are included in the bundled CLI SDK; `ballast inspect` lists
  the package.

## Migration steps

1. **Upgrade the CLI and JSR packages to 0.2.0.** Existing scripts need no
   import changes for OBS, Twitch, Sceneify or artifacts.
2. **Update any direct WebSocket usage.** Replace direct `WebSocket`/`ws` code
   with Effect Socket calls; for example:

   ```ts
   import { Effect } from "effect";
   import { Socket } from "effect/socket";
   import * as Ballast from "@ballast/core";

   export default Ballast.script(function* () {
     yield* Ballast.run(
       Effect.scoped(
         Effect.gen(function* () {
           const socket = yield* Socket.makeWebSocket("ws://127.0.0.1:47832");
           const reader = yield* socket.reader;
           const writer = yield* socket.writer;
           yield* writer.write("hello");
           yield* reader.pull;
         }),
       ),
     );
   });
   ```

3. **Move WebSocket servers to the resource API.** Remove
   `@effect/platform-node`/`NodeSocketServer` layers and declare a server in
   script init:

   ```ts
   import { Effect } from "effect";
   import * as Ballast from "@ballast/core";
   import * as WebSocket from "@ballast/websocket";

   export default Ballast.script(function* () {
     const echo = yield* WebSocket.WebSocketServer("echo");
     yield* Ballast.run(
       echo.run((socket) =>
         Effect.scoped(
           Effect.gen(function* () {
             const reader = yield* socket.reader;
             const writer = yield* socket.writer;
             while (true) {
               const frames = yield* reader.pull;
               for (const frame of frames) {
                 if (typeof frame === "string") yield* writer.write(`echo: ${frame}`);
               }
             }
           }),
         ),
       ),
     );
   });
   ```

   Add the server config to `ballast.config.json`:

   ```json
   {
     "$schema": "./ballast.config.schema.json",
     "echo": { "host": "127.0.0.1", "port": 47832 }
   }
   ```

   Run `ballast schema <script.ts>` to regenerate the config schema with the
   `websocket.server` resource fields.

4. **Check scripts.** Run `ballast check <script.ts>`; fix any now-restricted
   capability imports using the guidance above.

See `examples/websocket/index.ts` for a complete client + server example, and
`MIGRATION.md` for the older Ballast 1 to Ballast 2 guide.
