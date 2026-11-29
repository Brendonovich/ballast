import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";
import { discoverIntegrationsCached } from "@ballast/integration-sdk";
import type { LoadedIntegration } from "@ballast/integration-sdk";

/**
 * Where the service looks for integration packages. Discovery is by directory
 * convention, never by a list in source:
 *
 * - `BALLAST_INTEGRATION_PATH` (path-delimited) wins, for development of
 *   out-of-tree packages;
 * - `integrations/` next to the running service entry, in packaged builds;
 * - the monorepo's `packages/integrations`, when running from source.
 */
export const integrationRoots = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<string> => {
  const configured = env["BALLAST_INTEGRATION_PATH"];
  if (configured !== undefined && configured.trim() !== "") {
    return configured.split(delimiter).filter((entry) => entry !== "");
  }
  return [
    fileURLToPath(new URL("./integrations", import.meta.url)),
    fileURLToPath(new URL("../../../../packages/integrations", import.meta.url)),
  ];
};

/**
 * Load every discoverable integration package. A package that opts in but
 * fails to load is fatal: silently dropping it would hide connections the
 * user already configured.
 */
export const loadIntegrations = (
  roots: ReadonlyArray<string> = integrationRoots(),
): Effect.Effect<ReadonlyArray<LoadedIntegration>, Error> =>
  Effect.tryPromise({
    try: () => discoverIntegrationsCached(roots),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.map((loaded) => [...new Map(loaded.map((entry) => [entry.directory, entry])).values()]),
  );

/** Every descriptor the loaded packages contribute, in discovery order. */
export const descriptorsOf = (
  loaded: ReadonlyArray<LoadedIntegration>,
  env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => loaded.flatMap((entry) => entry.module.descriptors(env));
