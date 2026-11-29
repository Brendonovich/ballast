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
    integration: "obs",
    title: "OBS Studio",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "url",
        label: "WebSocket URL",
        kind: "url",
        required: true,
        placeholder: "ws://127.0.0.1:4455",
      },
      {
        key: "password",
        label: "Password",
        kind: "secret",
        required: false,
        description: "Stored in Ballast's data directory with 0600 file permissions.",
      },
    ],
    description:
      "OBS WebSocket 5.x: scenes, sources, filters, transitions, recording and streaming.",
  },
];
