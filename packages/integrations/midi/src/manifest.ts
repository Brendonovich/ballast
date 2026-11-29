import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";
import { INPUT_INTEGRATION, OUTPUT_INTEGRATION } from "./constants.ts";

/**
 * Connection descriptors for the Add connection dialog. MIDI exports two
 * resources: an input port that publishes events and an output port that
 * executes send requests. Pure data with no driver or Effect imports, so the
 * service, the development harness and a future integration registry can load
 * this without starting a runtime.
 */
export const connectionIntegrations = (
  _env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [
  {
    integration: INPUT_INTEGRATION,
    title: "MIDI input",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "input",
        label: "Input port",
        kind: "text",
        required: true,
      },
    ],
    description: "Listens to a MIDI input port and publishes note, control, program and raw messages.",
  },
  {
    integration: OUTPUT_INTEGRATION,
    title: "MIDI output",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "output",
        label: "Output port",
        kind: "text",
        required: true,
        description: "Default output port for send requests.",
      },
    ],
    description: "Sends note, control, program and raw messages to a MIDI output port.",
  },
];
