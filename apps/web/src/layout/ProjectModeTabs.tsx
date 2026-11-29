import { For, Show } from "solid-js";
import type { JSX } from "solid-js";

import { cx } from "../ui/primitives.tsx";

/** A project window's top-level tabs. Develop and View are persisted modes; Connections is a route. */
export type ProjectTab = "view" | "develop" | "connections";

const tabs: ReadonlyArray<{ readonly tab: ProjectTab; readonly label: string }> = [
  { tab: "view", label: "View" },
  { tab: "develop", label: "Develop" },
  { tab: "connections", label: "Connections" },
];

/** The project window's View / Develop / Connections tabs, centred in the top bar. */
export const ProjectModeTabs = (props: {
  readonly selected: ProjectTab;
  readonly attention: number;
  readonly onSelect: (tab: ProjectTab) => void;
}): JSX.Element => (
  <div
    role="group"
    aria-label="Project"
    data-testid="project-mode"
    class="flex h-7 items-center gap-0.5 rounded-md bg-[var(--v2-background-bg-layer-02)] p-0.5"
  >
    <For each={tabs}>
      {(option) => {
        const selected = (): boolean => props.selected === option.tab;
        return (
          <button
            type="button"
            data-testid={`project-mode-${option.tab}`}
            aria-pressed={selected()}
            class={cx(
              "inline-flex h-6 items-center gap-1.5 rounded px-2 text-[12px] transition-colors",
              selected()
                ? "bg-canvas text-strong shadow-[var(--v2-elevation-button-neutral)]"
                : "text-muted hover:text-body",
            )}
            onClick={() => props.onSelect(option.tab)}
          >
            {option.label}
            <Show when={option.tab === "connections" && props.attention > 0}>
              <span
                data-testid="connections-attention"
                aria-label="Connections need attention"
                class="size-1.5 rounded-full bg-warning"
              />
            </Show>
          </button>
        );
      }}
    </For>
  </div>
);
