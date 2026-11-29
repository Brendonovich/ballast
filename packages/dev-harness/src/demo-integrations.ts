import type { ConnectionIntegration } from "@ballast/agent-protocol";
import { connectionIntegrations as harness } from "@ballast/harness/manifest";
import { connectionIntegrations as http } from "@ballast/module-http/manifest";
import { connectionIntegrations as keyboard } from "@ballast/module-keyboard/manifest";
import { connectionIntegrations as midi } from "@ballast/module-midi/manifest";
import { connectionIntegrations as obs } from "@ballast/module-obs/manifest";
import { connectionIntegrations as twitch } from "@ballast/module-twitch/manifest";
import { connectionIntegrations as vts } from "@ballast/module-vtube-studio/manifest";
import { connectionIntegrations as websocket } from "@ballast/module-websocket/manifest";

/**
 * Integration descriptors for the development harness. Harness tests feed
 * these to the mock agent so it lists the same connections as a live service.
 * They are never bundled into the app.
 */
export const harnessIntegrations: ReadonlyArray<ConnectionIntegration> = [
  ...obs(),
  ...twitch(),
  ...harness(),
  ...vts(),
  ...keyboard(),
  ...midi(),
  ...websocket(),
  ...http(),
];
