import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";

/**
 * Keyboard is service-level: there is nothing to configure, create or bind.
 * The driver listens once for the whole service, so this package contributes
 * no connection descriptors to the Add connection dialog.
 */
export const connectionIntegrations = (
  _env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [];
