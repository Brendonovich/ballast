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
    integration: "vts",
    title: "VTube Studio",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      { key: "url", label: "WebSocket URL", kind: "text", required: false, description: "Defaults to ws://127.0.0.1:8001." },
      { key: "pluginName", label: "Plugin name", kind: "text", required: false, description: "Shown in the VTube Studio approval dialog." },
      { key: "pluginDeveloper", label: "Plugin developer", kind: "text", required: false },
      { key: "pluginIcon", label: "Plugin icon (base64, 128x128)", kind: "text", required: false },
    ],
    description: "VTube Studio plugin approval, hotkeys and model parameters.",
  },
];
