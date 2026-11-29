import * as Effect from "effect/Effect";
import { connectionRequestError } from "@ballast/core";
import type { IntegrationDriver } from "@ballast/integration-sdk";
import { handleHarnessRequest, startHarnessDriver } from "./driver.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  harness: {
    configured: () => true,
    start: (input, host) =>
      Effect.gen(function* () {
        const prefix = "harness/" + input.slot + "/";
        yield* startHarnessDriver(
          (key, payload) =>
            host.publish(key.startsWith(prefix) ? key.slice(prefix.length) : key, payload),
          input.slot,
        ).pipe(Effect.forkScoped);
        yield* host.patch({
          status: "connected",
          detail: "In-process harness driver",
          lastConnectedAt: Date.now(),
          lastError: null,
        });
        return {
          ready: Effect.void,
          request: (request, requestInput) =>
            handleHarnessRequest(request, requestInput).pipe(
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
