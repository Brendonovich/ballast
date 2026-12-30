import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as WebSocket from "@ballast/websocket";

const encoder = new TextEncoder();

export default Ballast.script(function* () {
  const echo = yield* WebSocket.WebSocketServer("echo");
  return Effect.gen(function* () {
    const server = yield* echo.handle;
    return yield* server.run((socket) =>
      Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* socket.reader;
          const writer = yield* socket.writer;
          while (true) {
            const batch = yield* reader.pull;
            for (const item of batch) {
              if (typeof item === "string") yield* writer.write(`echo:${item}`);
              else yield* writer.write(encoder.encode(`echo:${item.byteLength}`));
            }
          }
        }),
      ).pipe(Effect.catch(() => Effect.void)),
    );
  });
});
