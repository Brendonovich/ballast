import { Effect } from "effect";
import { Socket } from "effect/socket";
import * as Ballast from "@ballast/core";
import * as WebSocket from "@ballast/websocket";

export default Ballast.script(function* () {
	const echo = yield* WebSocket.WebSocketServer("echo");

	yield* Ballast.run(
		Effect.all(
			[
				// Server: echo every frame back to the connected client.
				echo.run((socket) =>
					Effect.scoped(
						Effect.gen(function* () {
							const reader = yield* socket.reader;
							const writer = yield* socket.writer;
							while (true) {
								const batch = yield* reader.pull;
								for (const frame of batch) {
									if (typeof frame === "string") {
										yield* Effect.log(`server received: ${frame}`);
										yield* writer.write(`echo: ${frame}`);
									} else {
										yield* writer.write(frame);
									}
								}
							}
						}),
					).pipe(Effect.catch(() => Effect.void)),
				),
				// Client: send a message every couple of seconds and log replies.
				Effect.scoped(
					Effect.gen(function* () {
						const socket = yield* Socket.makeWebSocket(
							`ws://${yield* echo.address}`,
						);
						const reader = yield* socket.reader;
						const writer = yield* socket.writer;
						yield* Effect.forkChild(
							Effect.gen(function* () {
								while (true) {
									const batch = yield* reader.pull;
									for (const frame of batch) {
										yield* Effect.log(`client received: ${String(frame)}`);
									}
								}
							}),
						);
						let sequence = 0;
						while (true) {
							sequence += 1;
							const message = `hello ${sequence}`;
							yield* writer.write(message);
							yield* Effect.log(`client sent: ${message}`);
							yield* Effect.sleep("2 seconds");
						}
					}),
				),
			],
			{ concurrency: "unbounded" },
		),
	);
});
