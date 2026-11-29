import type { JSX } from "solid-js";

import { cx, surface } from "../ui/primitives.tsx";
import { ConnectionsScreen } from "./ConnectionsScreen.tsx";

/**
 * Connections inside a project window. The route keeps the project id, so the
 * window stays scoped to its project; the top bar's tabs navigate back.
 */
export const ProjectConnectionsScreen = (): JSX.Element => (
  <div class="h-full p-2" data-testid="project-section" data-section="connections">
    <div class={cx("h-full overflow-y-auto", surface)}>
      <div class="mx-auto w-full max-w-[880px] px-8 pb-8 pt-4">
        <ConnectionsScreen />
      </div>
    </div>
  </div>
);
