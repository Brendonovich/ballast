import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Socket } from "effect/socket";
import { agentError } from "@ballast/agent-protocol";
import type { ConnectionApproval } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type {
  DriverInstance,
  DriverStartInput,
  IntegrationDriver,
} from "@ballast/integration-sdk";
import { VTubeStudioDriver } from "./driver/index.ts";
import type { VTubeStudioSubscription } from "./driver/index.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const subscriptionsFor = (
  input: DriverStartInput,
): ReadonlyArray<VTubeStudioSubscription> =>
  input.scripts.flatMap((script) =>
    script.manifest.topics
      .filter((topic) => topic.integration === "vts" && script.slots.includes(topic.slot))
      .map((topic) => ({
        topic: topic.topic,
        ...(topic.condition === undefined ? {} : { condition: topic.condition }),
      })),
  );

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  vts: {
    start: (input, host) =>
      Effect.gen(function* () {
        const webSocketConstructor = yield* Socket.WebSocketConstructor;
        const layer = VTubeStudioDriver.layer({
          slot: input.slot,
          dataDir: host.dataDir,
          subscriptions: subscriptionsFor(input),
          ...(input.values["url"] === undefined ? {} : { url: input.values["url"] }),
          ...(input.values["pluginName"] === undefined
            ? {}
            : { pluginName: input.values["pluginName"] }),
          ...(input.values["pluginDeveloper"] === undefined
            ? {}
            : { pluginDeveloper: input.values["pluginDeveloper"] }),
          ...(input.values["pluginIcon"] === undefined
            ? {}
            : { pluginIcon: input.values["pluginIcon"] }),
          publish: (key, payload) => {
            const prefix = "vts/" + input.slot + "/";
            host.publish(key.startsWith(prefix) ? key.slice(prefix.length) : key, payload);
          },
        }).pipe(Layer.provide(Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor)));
        const built = yield* Layer.build(layer).pipe(
          Effect.mapError((error) => agentError("invalid", error.message)),
        );
        const driver = Context.get(built, VTubeStudioDriver);
        yield* driver.statusChanges.pipe(
          Stream.runForEach((status) => {
            const approval: ConnectionApproval | undefined =
              status.state === "waiting-for-approval"
                ? {
                    kind: "vtuber-studio",
                    ...(status.message === undefined ? {} : { message: status.message }),
                  }
                : undefined;
            return host.patch({
              status:
                status.state === "connected"
                  ? "connected"
                  : status.state === "error"
                    ? "error"
                    : status.state === "disconnected"
                      ? "disconnected"
                      : "connecting",
              needsReauth: false,
              approval: approval ?? null,
              lastError: status.message ?? null,
              detail:
                status.state === "connected"
                  ? "VTube Studio" +
                    (status.vTubeStudioVersion === undefined ? "" : " " + status.vTubeStudioVersion)
                  : (status.message ?? null),
              ...(status.state === "connected"
                ? { lastConnectedAt: status.lastConnectedAt ?? Date.now() }
                : {}),
            });
          }),
          Effect.forkScoped,
        );
        yield* host.log(
          "info",
          input.connectionId + " VTube Studio driver started (" + driver.url + ")",
        );
        yield* host.patch({ status: "connecting", lastError: null });
        const instance: DriverInstance = {
          ready: driver.ready,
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
            driver
              .resolveOptions({
                integration: input.integration,
                slot: input.slot,
                source,
              })
              .pipe(Effect.mapError((error) => agentError("upstream", error.message))),
        };
        return instance;
      }),
  },
};
