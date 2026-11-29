import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import type { ConnectionApproval, PermissionStatus } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type { DriverInstance, DriverPatch, IntegrationDriver } from "@ballast/integration-sdk";
import type { ConnectionStatus } from "@ballast/agent-protocol";
import { Driver as KeyboardDriver, layer as keyboardLayer } from "./driver/index.ts";
import { devKeyboardLayer } from "./driver/dev.ts";
import type { DriverStatus } from "./driver/driver.ts";
import type { DriverTopic } from "./driver/driver.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const isPermission = (value: string | undefined): value is PermissionStatus =>
  value === "granted" || value === "denied" || value === "unknown";

const patchFor = (status: DriverStatus) => {
  const permission = "permission" in status ? status.permission : undefined;
  const approval: ConnectionApproval | undefined =
    status.platform === "darwin" && permission !== undefined && permission !== "granted"
      ? {
          kind: "accessibility",
          status: permission,
          ...("hint" in status && status.hint !== undefined ? { message: status.hint } : {}),
        }
      : undefined;
  const mapped: ConnectionStatus =
    status.state === "listening"
      ? "connected"
      : status.state === "error"
        ? "error"
        : status.state === "disconnected"
          ? "disconnected"
          : "connecting";
  const patch: DriverPatch = {
    status: mapped,
    approval: approval ?? null,
    lastError:
      status.state === "listening"
        ? null
        : "message" in status
          ? status.message
          : null,
    detail:
      status.state === "listening"
        ? (status.hint ?? "Keyboard " + status.platform)
        : "message" in status
          ? ("hint" in status ? (status.hint ?? status.message) : status.message)
          : null,
    ...(status.state === "listening" ? { lastConnectedAt: Date.now() } : {}),
  };
  return patch;
};

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  keyboard: {
    start: (input, host) =>
      Effect.gen(function* () {
        const devInput = yield* host.env(["BALLAST_DEV_FAKE_INPUT"]);
        const built = yield* Layer.build(
          devInput["BALLAST_DEV_FAKE_INPUT"] === "1" ? devKeyboardLayer : keyboardLayer,
        );
        const driver = Context.get(built, KeyboardDriver);
        const topics: ReadonlyArray<DriverTopic> = input.scripts.flatMap((script) =>
          script.manifest.topics
            .filter((topic) => topic.integration === "keyboard" && script.slots.includes(topic.slot))
            .map((topic) => ({
              topic: topic.topic,
              ...(topic.condition === undefined ? {} : { condition: topic.condition }),
            })),
        );
        const connect = (permission?: PermissionStatus) =>
          driver
            .connect({
              slot: input.slot,
              topics,
              ...(permission === undefined ? {} : { permission }),
            })
            .pipe(
              Effect.mapError((error) => agentError("upstream", error.message)),
              Effect.andThen(Effect.flatMap(driver.status, (status) => host.patch(patchFor(status)))),
            );
        const reported = (yield* host.permissions)["accessibility"] ?? "unknown";
        const configured = input.values["permission"];
        const permission: PermissionStatus | undefined =
          reported === "unknown"
            ? isPermission(configured)
              ? configured
              : undefined
            : reported;
        yield* connect(permission);
        yield* driver.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => host.publish(event.topic, event.payload, { key: event.key })),
          ),
          Effect.forkScoped,
        );
        yield* host.log("info", input.connectionId + " keyboard hook listening");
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
          reportPermission: (permission, status) =>
            permission === "accessibility" ? connect(status) : Effect.void,
        };
        return instance;
      }),
  },
};
