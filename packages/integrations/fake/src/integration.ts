import * as Effect from "effect/Effect";
import { connectionRequestError } from "@ballast/core";
import type { IntegrationDriver } from "@ballast/integration-sdk";
import { handleFakeRequest, startFakeDriver } from "./driver.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  fake: {
    configured: () => true,
    start: (input, host) =>
      Effect.gen(function* () {
        const prefix = "fake/" + input.slot + "/";
        yield* startFakeDriver(
          (key, payload) =>
            host.publish(key.startsWith(prefix) ? key.slice(prefix.length) : key, payload),
          input.slot,
        ).pipe(Effect.forkScoped);
        yield* host.patch({
          status: "connected",
          detail: "In-process test driver",
          lastConnectedAt: Date.now(),
          lastError: null,
        });
        return {
          ready: Effect.void,
          request: (request, requestInput) =>
            handleFakeRequest(request, requestInput).pipe(
              Effect.mapError((message) =>
                connectionRequestError({
                  integration: input.integration,
                  slot: input.slot,
                  connectionId: input.connectionId,
                  message,
                }),
              ),
            ),
        };
      }),
  },
};
