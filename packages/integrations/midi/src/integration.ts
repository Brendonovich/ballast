import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type { DriverInstance, IntegrationDriver } from "@ballast/integration-sdk";
import { Driver as MidiDriver, layer as midiLayer } from "./driver/index.ts";
import { devMidiLayer } from "./driver/dev.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  midi: {
    start: (input, host) =>
      Effect.gen(function* () {
        const devInput = yield* host.env(["BALLAST_DEV_FAKE_INPUT"]);
        const built = yield* Layer.build(
          devInput["BALLAST_DEV_FAKE_INPUT"] === "1" ? devMidiLayer : midiLayer,
        );
        const driver = Context.get(built, MidiDriver);
        yield* driver
          .connect({
            slot: input.slot,
            topics: input.scripts.flatMap((script) =>
              script.manifest.topics
                .filter((topic) => topic.integration === "midi" && script.slots.includes(topic.slot))
                .map((topic) => ({
                  topic: topic.topic,
                  ...(topic.condition === undefined ? {} : { condition: topic.condition }),
                })),
            ),
            ...(input.values["input"] === undefined ? {} : { input: input.values["input"] }),
            ...(input.values["output"] === undefined ? {} : { output: input.values["output"] }),
          })
          .pipe(Effect.mapError((error) => agentError("upstream", error.message)));
        yield* driver.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => host.publish(event.topic, event.payload, { key: event.key })),
          ),
          Effect.forkScoped,
        );
        yield* Effect.flatMap(driver.status, (status) =>
          host.patch({
            status:
              status.state === "connected"
                ? "connected"
                : status.state === "error"
                  ? "error"
                  : status.state === "disconnected"
                    ? "disconnected"
                    : "connecting",
            lastError: status.state === "error" ? status.message : null,
            detail:
              status.state === "connected"
                ? "MIDI " + (status.input ?? "(no input)") + " -> " + (status.output ?? "(no output)")
                : status.state === "error"
                  ? status.message
                  : null,
            ...(status.state === "connected" ? { lastConnectedAt: Date.now() } : {}),
          }),
        );
        const instance: DriverInstance = {
          ready: Effect.void,
          request: (request, requestInput) =>
            driver.request(request, requestInput).pipe(
              Effect.mapError((error) =>
                connectionRequestError({
                  integration: input.integration,
                  slot: input.slot,
                  connectionId: input.connectionId,
                  message: error.message,
                }),
              ),
            ),
          optionValues: (source) =>
            driver.options(source).pipe(
              Effect.mapError((error) => agentError("upstream", error.message)),
            ),
        };
        return instance;
      }),
  },
};
