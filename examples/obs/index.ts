import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export default Ballast.script(function* () {
	// Plan phase: records the OBS connection declaration without opening a socket.
	const obs = yield* OBS.connection("main");
	const programSceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(
		obs,
		{ id: "program-scene" },
	);

	// Runtime phase: only this handler gets a live client.
	yield* Ballast.run(
		Effect.gen(function* () {
			const client = yield* obs.client;
			const { scenes } = yield* client.call("GetSceneList", undefined);

			const cycleScenes =
				scenes.length === 0
					? Effect.never
					: Effect.forEach(
							scenes,
							(scene) =>
								Effect.gen(function* () {
									yield* client.call("SetCurrentProgramScene", {
										sceneName: scene.sceneName,
									});
									yield* Effect.sleep("5 seconds");
								}),
							{ discard: true },
						).pipe(Effect.forever);

			yield* Effect.all(
				[
					cycleScenes,
					programSceneChanged.forEach((event) =>
						Effect.log(`Program scene: ${event.sceneName}`),
					),
				],
				{ concurrency: "unbounded" },
			);
		}),
	);
});
