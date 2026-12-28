import { Effect, Layer } from "effect";
import { Input, Scene, Sceneify } from "@sceneify/core";
import { ColorSource } from "@sceneify/sources";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

const background = Input.declare(ColorSource, {
  name: "Background",
  settings: { color: 0xff101014 },
});

const main = Scene.declare({
  name: "Main",
  items: { background: { source: background } },
});

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");

  yield* Ballast.run(
    Effect.gen(function* () {
      const scene = yield* Scene.sync(main);
      yield* scene.makeProgramScene;
    }).pipe(Effect.provide(Sceneify.layer.pipe(Layer.provide(obs.layer)))),
  );
});
