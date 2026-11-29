import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import type { AgentError } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type {
  DriverHost,
  DriverInstance,
  DriverServices,
  DriverStartInput,
  IntegrationDriver,
} from "@ballast/integration-sdk";
import { INPUT_INTEGRATION, OUTPUT_INTEGRATION } from "./constants.ts";
import { Driver as MidiDriver, layer as midiLayer } from "./driver/index.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const valueOf = (
  values: Readonly<Record<string, string>>,
  key: string,
): string | undefined => {
  const value = values[key]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

const topicsFor = (input: DriverStartInput) =>
  input.scripts.flatMap((script) =>
    script.manifest.topics
      .filter(
        (topic) =>
          topic.integration === input.integration && script.slots.includes(topic.slot),
      )
      .map((topic) => ({
        topic: topic.topic,
        ...(topic.condition === undefined ? {} : { condition: topic.condition }),
      })),
  );

const startMidi = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<DriverInstance, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const built = yield* Layer.build(midiLayer);
    const driver = Context.get(built, MidiDriver);
    const inputPort = valueOf(input.values, "input");
    const outputPort = valueOf(input.values, "output");
    yield* driver
      .connect({
        slot: input.slot,
        topics: topicsFor(input),
        ...(inputPort === undefined ? {} : { input: inputPort }),
        ...(outputPort === undefined ? {} : { output: outputPort }),
      })
      .pipe(Effect.mapError((error) => agentError("upstream", error.message)));

    if (input.integration === INPUT_INTEGRATION) {
      yield* driver.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => host.publish(event.topic, event.payload, { key: event.key })),
        ),
        Effect.forkScoped,
      );
    }

    yield* Effect.flatMap(driver.status, (status) => {
      const port =
        status.state === "connected"
          ? input.integration === INPUT_INTEGRATION
            ? status.input
            : status.output
          : undefined;
      const label = input.integration === INPUT_INTEGRATION ? "MIDI input " : "MIDI output ";
      return host.patch({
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
            ? label + (port ?? "(none)")
            : status.state === "error"
              ? status.message
              : null,
        ...(status.state === "connected" ? { lastConnectedAt: Date.now() } : {}),
      });
    });

    const instance: DriverInstance = {
      ready: Effect.void,
      request: (request, requestInput) =>
        input.integration === INPUT_INTEGRATION
          ? Effect.fail(
              connectionRequestError({
                integration: input.integration,
                slot: input.slot,
                connectionId: input.connectionId,
                message: "MIDI input connections cannot send messages; use a MIDI output connection",
              }),
            )
          : driver.request(request, requestInput).pipe(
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
  });

/** One driver per exported resource: the input port and the output port. */
export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  [INPUT_INTEGRATION]: { start: startMidi },
  [OUTPUT_INTEGRATION]: { start: startMidi },
};
