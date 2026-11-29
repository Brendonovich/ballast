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
    integration: "websocket-client",
    title: "WebSocket client",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "url",
        label: "URL",
        kind: "url",
        required: true,
        placeholder: "ws://127.0.0.1:8080",
      },
    ],
    description: "Connects out to a WebSocket server.",
  },
  {
    integration: "websocket-server",
    title: "WebSocket server",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "port",
        label: "Port",
        kind: "text",
        required: false,
        placeholder: "8080",
        description:
          "Used by scripts that do not declare a port; a script's declared port wins.",
      },
    ],
    description: "Accepts local WebSocket clients on a port.",
  },
];
