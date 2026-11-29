import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";

/**
 * Connection descriptors for the Add connection dialog. Pure data with only
 * type imports, so a development harness can load this without pulling in the
 * driver or Effect.
 */
export const connectionIntegrations = (
  _env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [
  {
    integration: "harness",
    title: "Harness",
    location: "local",
    modes: ["local-app"],
    requiresAuth: false,
    fields: [
      {
        key: "prefix",
        label: "Prefix",
        kind: "text",
        required: false,
        placeholder: ">",
      },
    ],
    description: "Deterministic in-process development integration.",
  },
];
