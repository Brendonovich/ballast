import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";

/**
 * Connection descriptors for the Add connection dialog. Pure data with only
 * type imports, so the service, the development harness and a future integration
 * registry can load this without pulling in the driver or Effect.
 */
const text = (key: string, label: string, description?: string) => ({
  key,
  label,
  kind: "text" as const,
  required: false,
  ...(description === undefined ? {} : { description }),
});

export const connectionIntegrations = (
  _env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [
  {
    integration: "http",
    title: "HTTP webhooks",
    location: "either",
    modes: ["auto", "local-app", "cloud"],
    requiresAuth: false,
    fields: [
      { key: "webhookTransport", label: "Webhook transport", kind: "select", required: false, options: ["local", "cloud"] },
      text("webhookHookId", "Cloud hook id", "Optional stable id; generated from the slot otherwise."),
      text("webhookHost", "Webhook host", "Defaults to 127.0.0.1."),
      text("webhookPort", "Webhook port", "Defaults to 8787."),
      text("webhookPath", "Webhook path", "Defaults to /hooks/<slot>."),
      { key: "webhookVerification", label: "Webhook verification", kind: "select", required: false, options: ["none", "shared-secret", "hmac-sha256"] },
      text("webhookHeader", "Verification header"),
      { key: "webhookSecret", label: "Verification secret", kind: "secret", required: false },
      text("webhookTimestampHeader", "Timestamp header"),
      text("webhookTolerance", "Timestamp tolerance (seconds)"),
      text("webhookResponseStatus", "Static response status"),
      text("webhookResponseBody", "Static response body"),
      text("webhookMaxAgeMs", "Max event age (ms)"),
      { key: "webhookOnStale", label: "Stale events", kind: "select", required: false, options: ["drop", "deliver"] },
    ],
    description: "Verified local or cloud webhooks; outbound HTTP uses Effect's HttpClient.",
  },
];
