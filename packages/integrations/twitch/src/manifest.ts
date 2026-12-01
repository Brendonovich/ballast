import type { ConnectionIntegration, IntegrationEnvironment } from "@ballast/agent-protocol";

/**
 * The port Ballast tells users to register in the Twitch developer console.
 * Twitch requires an exact redirect URI match, so this must stay stable unless
 * BALLAST_TWITCH_CALLBACK_PORT overrides it.
 */
export const DEFAULT_TWITCH_CALLBACK_PORT = 17345;

/** Own-app OAuth redirect the user registers, honouring the port override. */
export const twitchRedirectUrl = (env: IntegrationEnvironment = {}): string => {
  const configured = env["BALLAST_TWITCH_CALLBACK_PORT"];
  const parsed =
    configured === undefined || configured.trim() === ""
      ? DEFAULT_TWITCH_CALLBACK_PORT
      : Number(configured);
  const port =
    Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535
      ? parsed
      : DEFAULT_TWITCH_CALLBACK_PORT;
  return "http://localhost:" + port + "/callback";
};

/**
 * Connection descriptors for the Add connection dialog. Pure data with only
 * type imports, so the service, the development harness and a future integration
 * registry can load this without pulling in the driver or Effect.
 */
export const connectionIntegrations = (
  env: IntegrationEnvironment = {},
): ReadonlyArray<ConnectionIntegration> => [
  {
    integration: "twitch",
    title: "Twitch Account",
    location: "either",
    modes: ["auto", "local-app", "cloud"],
    requiresAuth: true,
    fields: [
      {
        key: "clientId",
        label: "Client ID",
        kind: "text",
        required: false,
        description: "From your Twitch application; used in local-app mode.",
      },
      {
        key: "clientSecret",
        label: "Client secret",
        kind: "secret",
        required: false,
        description: "Only used in local-app mode. Never leaves this machine.",
      },
      {
        key: "connection",
        label: "Cloud connection",
        kind: "text",
        required: false,
        description: "Cloud Twitch connection id or login, for cloud mode.",
      },
    ],
    description:
      "A Twitch account through the Ballast cloud relay or your own Twitch application.",
    redirectUrl: twitchRedirectUrl(env),
  },
];
