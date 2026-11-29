import type {
  ConnectionIntegration,
  IntegrationEnvironment,
} from "@ballast/agent-protocol";
import type { IntegrationDriver } from "./driver.ts";

/**
 * What one installed integration package contributes. A package opts in from
 * its own package.json:
 *
 *     { "ballast": { "integration": "./src/integration.ts" } }
 *
 * The service discovers packages, imports that entry at run time and reads
 * the descriptors from it. Nothing in the service enumerates integrations.
 */
export interface IntegrationModule {
  /**
   * Connection descriptors for the Add connection dialog. One package can
   * provide several kinds (for example a WebSocket client and server).
   */
  readonly descriptors: (
    env: IntegrationEnvironment,
  ) => ReadonlyArray<ConnectionIntegration>;
  /**
   * Connection driver, keyed by integration kind. Absent only for packages
   * that contribute descriptors without a runtime (none of the built-ins).
   * Loaded lazily so a descriptor-only consumer never starts a driver.
   */
  readonly drivers?: Readonly<Record<string, IntegrationDriver>>;
}

/** A package entry point after the service has imported it. */
export interface LoadedIntegration {
  /** Directory the package was discovered in. */
  readonly directory: string;
  /** Package name from its package.json. */
  readonly packageName: string;
  readonly module: IntegrationModule;
}
