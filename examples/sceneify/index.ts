import { Effect, Layer } from "effect";
import { Input, Scene, Sceneify } from "@sceneify/core";
import { ColorSource } from "@sceneify/sources";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";
import * as Twitch from "@ballast/twitch";

const background = Input.declare(ColorSource, {
	name: "Background",
	settings: { color: 0xff101014, width: 1920, height: 1080 },
});

const main = Scene.declare({
	name: "Main",
	items: {
		background: { source: background },
	},
});

export default Ballast.script(function* () {
	const mainObs = yield* OBS.connection("main");
	const broadcaster = yield* Twitch.Account("broadcaster");

	const sceneify = Sceneify.layer.pipe(Layer.provideMerge(mainObs.layer));
	const chatMessages = yield* Twitch.ChatMessage.subscribe(broadcaster, {
		id: "chat",
	});

	return Effect.all(
		[
			Effect.gen(function* () {
				const previous = yield* chatMessages.list();
				yield* Effect.log(`previous messages: ${previous.length}`);
				const scene = yield* Scene.sync(main);
				yield* scene.makeProgramScene;
			}),
			chatMessages.forEach((event) =>
				Effect.gen(function* () {
					yield* Effect.log(
						`${event.chatter_user_name}: ${event.message.text}`,
					);
					const obs = yield* mainObs.client;
					yield* obs.call("SetCurrentProgramScene", {
						sceneName: event.message.text,
					});
				}),
			),
		],
		{ concurrency: "unbounded", discard: true },
	).pipe(Effect.provide(sceneify));
});
