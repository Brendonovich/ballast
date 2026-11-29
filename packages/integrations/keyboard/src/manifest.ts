import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";

/**
 * Connection descriptors for the Add connection dialog. Pure data with only
 * type imports, so the service, the development harness and a future integration
 * registry can load this without pulling in the driver or Effect.
 */
export const connectionIntegrations = (
  _env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [
  {
    integration: "keyboard",
    title: "Keyboard",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "permission",
        label: "macOS permission",
        kind: "select",
        required: false,
        options: ["unknown", "granted", "denied"],
        description: "Provided by the shell where it can query Accessibility.",
      },
    ],
    description: "Global macOS keyboard input through Accessibility.",
  },
];
