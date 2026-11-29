import type { ConnectionIntegration } from "@ballast/agent-protocol";
import { connectionIntegrations as fake } from "@ballast/fake/manifest";
import { connectionIntegrations as http } from "@ballast/module-http/manifest";
import { connectionIntegrations as keyboard } from "@ballast/module-keyboard/manifest";
import { connectionIntegrations as midi } from "@ballast/module-midi/manifest";
import { connectionIntegrations as obs } from "@ballast/module-obs/manifest";
import { connectionIntegrations as twitch } from "@ballast/module-twitch/manifest";
import { connectionIntegrations as vts } from "@ballast/module-vtube-studio/manifest";
import { connectionIntegrations as websocket } from "@ballast/module-websocket/manifest";

/**
 * The real integration descriptors, fed to the in-browser mock so standalone
 * `pnpm dev` shows the same Add connection dialog as a live service. The
 * manifest modules are pure data, so nothing Node-only is bundled.
 */
export const demoIntegrations: ReadonlyArray<ConnectionIntegration> = [
  ...obs(),
  ...twitch(),
  ...fake(),
  ...vts(),
  ...keyboard(),
  ...midi(),
  ...websocket(),
  ...http(),
];
