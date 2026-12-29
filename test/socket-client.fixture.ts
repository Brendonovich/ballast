import { Effect } from "effect";
import { Socket } from "effect/socket";
import * as Ballast from "@ballast/core";

export default Ballast.script(function* () {
  yield* Ballast.run(
    Effect.scoped(
      Effect.gen(function* () {
        const url = process.env.BALLAST_TEST_WS_URL;
        if (url === undefined) {
          return yield* Effect.fail(new Error("BALLAST_TEST_WS_URL is not set"));
        }
        const socket = yield* Socket.makeWebSocket(url);
        const writer = yield* socket.writer;
        const reader = yield* socket.reader;
        yield* writer.write("ping");
        yield* reader.pull;
      }),
    ),
  );
});
