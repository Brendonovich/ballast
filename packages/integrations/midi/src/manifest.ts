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
    integration: "midi",
    title: "MIDI",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      { key: "input", label: "Input port", kind: "text", required: false, description: "Leave empty when the script only sends MIDI." },
      { key: "output", label: "Output port", kind: "text", required: false, description: "Default output for send requests." },
    ],
    description: "MIDI input/output ports for note, control and program messages.",
  },
];
