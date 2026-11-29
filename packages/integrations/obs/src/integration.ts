import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { agentError } from "@ballast/agent-protocol";
import type {
  DriverHost,
  DriverInstance,
  DriverStartInput,
  IntegrationDriver,
} from "@ballast/integration-sdk";
import { RequestSchemas } from "./generated/protocol.ts";
import { startObsDriver } from "./driver/driver.ts";
import type { ObsDriver } from "./driver/driver.ts";
import { obsPasswordEnvKey, resolveObsConnectionConfig } from "./driver/config.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Manifest topics for this connection, as `obs/<EventType>` names. */
const topicsFor = (input: DriverStartInput): ReadonlyArray<string> => [
  ...new Set(
    input.scripts.flatMap((script) =>
      script.manifest.topics
        .filter((topic) => topic.integration === "obs" && script.slots.includes(topic.slot))
        .map((topic) => topic.topic),
    ),
  ),
];

/** A five second scene cache, so param validation does not spam GetSceneList. */
const sceneOptions = (
  id: string,
  driver: ObsDriver,
  cache: Ref.Ref<{ readonly at: number; readonly values: ReadonlyArray<string> } | undefined>,
) =>
  Effect.gen(function* () {
    const cached = yield* Ref.get(cache);
    if (cached !== undefined && Date.now() - cached.at < 5_000) return cached.values;
    yield* driver.ready.pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(() => agentError("upstream", `OBS ${id} did not connect within 10s`)),
    );
    const response = yield* driver.request("GetSceneList", {}).pipe(
      Effect.mapError((error) => agentError("upstream", error.message)),
    );
    const decoded = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(RequestSchemas.GetSceneList.output)(response),
      catch: (cause) =>
        agentError("upstream", `Unexpected GetSceneList response: ${errorMessage(cause)}`),
    });
    const values = decoded.scenes.flatMap((scene) => {
      const name = scene["sceneName"];
      return typeof name === "string" ? [name] : [];
    });
    if (values.length === 0) {
      return yield* Effect.fail(agentError("upstream", `OBS ${id} returned no scenes`));
    }
    yield* Ref.set(cache, { at: Date.now(), values });
    return values;
  });

const start = (
  input: DriverStartInput,
  host: DriverHost,
) =>
  Effect.gen(function* () {
    const key = "obs/" + input.slot;
    const url = input.values["url"];
    const password = input.secrets["password"];
    const env = yield* host.env([obsPasswordEnvKey(input.slot)]);
    const resolved = yield* Effect.try({
      try: () =>
        resolveObsConnectionConfig(
          input.slot,
          {
            connections: new Map<string, string>(
              url === undefined || url === "" ? [] : [[key, url]],
            ),
            secrets: new Map<string, string>(
              password === undefined || password === "" ? [] : [[key, password]],
            ),
          },
          env,
        ),
      catch: (cause) => agentError("invalid", errorMessage(cause)),
    });
    const prefix = "obs/" + input.slot + "/";
    const driver = yield* startObsDriver({
      slot: input.slot,
      url: resolved.url,
      ...(resolved.password === undefined ? {} : { password: resolved.password }),
      topics: topicsFor(input).map((topic) =>
        topic.startsWith("obs/") ? topic.slice("obs/".length) : topic,
      ),
      publish: (topicKey, payload) =>
        host.publish(topicKey.startsWith(prefix) ? topicKey.slice(prefix.length) : topicKey, payload),
    });
    yield* host.patch({ status: "connecting", detail: resolved.url, lastError: null, nextRetryAt: null });
    yield* driver.statuses.pipe(
      Stream.runForEach((status) =>
        Effect.gen(function* () {
          const lastError =
            status._tag === "disconnected"
              ? status.error + " · retrying at " + new Date(status.retryAt).toLocaleTimeString()
              : status._tag === "error"
                ? status.error
                : undefined;
          yield* host.patch({
            status:
              status._tag === "connected"
                ? "connected"
                : status._tag === "error"
                  ? "error"
                  : status._tag === "disconnected"
                    ? "disconnected"
                    : "connecting",
            lastError: lastError ?? null,
            nextRetryAt: status._tag === "disconnected" ? status.retryAt : null,
            detail:
              status._tag === "connected"
                ? resolved.url
                : status._tag === "disconnected" || status._tag === "error"
                  ? status.error
                  : resolved.url,
            ...(status._tag === "connected" ? { lastConnectedAt: Date.now() } : {}),
          });
          if (status._tag === "connected") {
            yield* host.log("info", `${input.connectionId} connected (${resolved.url})`);
          }
          if (status._tag === "error") {
            yield* host.log("error", `${input.connectionId}: ${status.error}`);
          }
        }),
      ),
      Effect.forkScoped,
    );
    const cache = yield* Ref.make<{ readonly at: number; readonly values: ReadonlyArray<string> } | undefined>(undefined);
    const instance: DriverInstance = {
      ready: driver.ready,
      request: (request, requestInput) => driver.request(request, requestInput),
      optionValues: (source) =>
        source === "scenes"
          ? sceneOptions(input.connectionId, driver, cache)
          : Effect.fail(
              agentError("invalid", `No option provider for ${input.connectionId}/${source}`),
            ),
    };
    return instance;
  });

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  obs: {
    configured: ({ values, secrets }) => ((values["url"] ?? secrets["url"] ?? "").length > 0),
    start,
  },
};
