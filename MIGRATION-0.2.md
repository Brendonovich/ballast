# Migrating from Ballast 2 0.1.x to 0.2.0

The 0.2.0 socket changes added runtime-observed Effect sockets and a
first-class WebSocket server resource, and tightened the script capability lint.

The current source also has a **breaking script API change**: init must return
one runtime Effect instead of registering runtime handlers or cached layers.
No additional release version is assigned here. Keep resource and subscription
declarations in init, compose runtime branches with
`Effect.all([...], { concurrency: "unbounded" })`, and return that Effect.
Provide shared layers once around the whole program with `Effect.provide`.
Use `Effect.void` for declaration-only scripts and `Effect.never` for API-only
services that must remain alive. Program completion closes resources, API
servers and subscription producers; producer failure interrupts the program.

## What changed

- **New package:** `@ballast/websocket` (published to JSR at 0.2.0).
- **WebSocket server resource:** declare a server at the top level with
  `WebSocket.WebSocketServer("echo")`. Its config lives under `"echo"` with
  `host?` and `port`, and the handle exposes `.run(handler)`, `.server` and
  `.address`. No layer wiring or platform imports are needed.
- **Runtime-provided socket constructor:** scripts can use Effect's
  `Socket.makeWebSocket(url, options?)` or `Socket.layerWebSocket(...)`
  directly. The runtime provides an observed `Socket.WebSocketConstructor` to
  the returned program, subscription producers, resource connects and layers
  provided around the program.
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
- **Project dependencies:** `ballast install [directory]` runs the bundled pnpm
  against the nearest project `package.json` (adding packages is still done by
  the user with `pnpm add`). Script commands fail with a `ballast install` hint
  when declared third-party dependencies are missing.

## Migration steps

1. **Upgrade the CLI and JSR packages to 0.2.0.** OBS, Twitch, Sceneify and artifact imports remain the same, but migrate
   the initializer return value as described above.
2. **Update any direct WebSocket usage.** Replace direct `WebSocket`/`ws` code
   with Effect Socket calls; for example:

   ```ts
   import { Effect } from "effect";
   import { Socket } from "effect/socket";
   import * as Ballast from "@ballast/core";

   export default Ballast.script(function* () {
     return Effect.scoped(
       Effect.gen(function* () {
         const socket = yield* Socket.makeWebSocket("ws://127.0.0.1:47832");
         const reader = yield* socket.reader;
         const writer = yield* socket.writer;
         yield* writer.write("hello");
         yield* reader.pull;
       }),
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
     return echo.run((socket) =>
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
