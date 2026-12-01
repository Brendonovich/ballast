import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { JSX } from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import type { RouteSectionProps } from "@solidjs/router";

import { getDesktopBridge } from "../bridge.ts";
import type { HomeRoute } from "../bridge.ts";
import { useAgent } from "../state/context.tsx";
import { connectionNeedsAttention } from "../lib/format.ts";
import { canRestart, issueTarget, projectAction } from "../lib/project-health.ts";
import { focusConnection, requestProjectIntent } from "../lib/project-intent.ts";
import type { ProjectIssue, ProjectStatus } from "@ballast/agent-protocol";
import { ProjectStatusButton } from "./IssuesPopover.tsx";
import { TRAFFIC_LIGHT_INSET, insetTitleBar } from "../lib/titlebar.ts";
import { ConnectionsIcon, PanelLeftIcon, PanelRightIcon, ProjectsIcon, SettingsIcon } from "../ui/icons.tsx";
import { isSidebarShortcut } from "../lib/sidebar-layout.ts";
import { leftSidebarHidden, toggleLeftSidebar } from "../state/left-sidebar.ts";
import { projectMode, setProjectMode } from "../state/project-mode.ts";
import {
  projectSidebarCollapsed,
  toggleProjectSidebar,
} from "../state/project-sidebar.ts";
import {
  artifactFromPath,
  projectIdFromPath,
  projectPath,
  projectSectionFromPath,
  projectSectionPath,
} from "../lib/routes.ts";
import type { ProjectSection } from "../lib/routes.ts";
import type { IconProps } from "../ui/icons.tsx";
import { Button, Spinner, StatusDot, cx } from "../ui/primitives.tsx";
import { NewProjectDialog } from "../screens/ProjectsScreen.tsx";
import { AgentSetupDialog } from "../screens/project/AgentSetup.tsx";
import { ONBOARDING_PATH } from "../lib/onboarding.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { ProjectModeTabs } from "./ProjectModeTabs.tsx";
import type { ProjectTab } from "./ProjectModeTabs.tsx";
import { RunButton } from "../screens/project/RunButton.tsx";
import { ShareButton } from "../screens/project/ShareButton.tsx";
import { OpenInButton } from "../screens/project/OpenInButton.tsx";

interface NavItem {
  readonly route: HomeRoute;
  readonly href: string;
  readonly label: string;
  readonly icon: (props: IconProps) => JSX.Element;
  readonly active: (path: string) => boolean;
}

const nav: ReadonlyArray<NavItem> = [
  {
    route: "projects",
    href: "/projects",
    label: "Projects",
    icon: ProjectsIcon,
    active: (path) => path === "/" || path.startsWith("/projects"),
  },
  {
    route: "connections",
    href: "/connections",
    label: "Connections",
    icon: ConnectionsIcon,
    active: (path) => path.startsWith("/connections"),
  },
  {
    route: "settings",
    href: "/settings",
    label: "Settings",
    icon: SettingsIcon,
    active: (path) => path.startsWith("/settings"),
  },
];

const sectionTitle: Record<ProjectSection, string> = {
  connections: "Connections",
};

export const AppShell = (props: RouteSectionProps): JSX.Element => {
  const store = useAgent();
  const location = useLocation();
  const navigate = useNavigate();
  const bridge = getDesktopBridge();
  const inset = insetTitleBar();
  const [creating, setCreating] = createSignal(false);
  const [connectingAgent, setConnectingAgent] = createSignal(false);

  onMount(() => {
    store.start();
    void store.whenReady().then(() => {
      void store.loadIntegrations();
      void store.refreshProjectConsents();
    });
  });

  const projectId = (): string | undefined => projectIdFromPath(location.pathname);
  const artifactName = (): string | undefined => artifactFromPath(location.pathname);
  const section = (): ProjectSection | undefined => projectSectionFromPath(location.pathname);
  const projectWindow = (): boolean => projectId() !== undefined;
  /** The project view itself, where the left sidebar lives. */
  const projectView = (): boolean =>
    projectWindow() && section() === undefined && artifactName() === undefined;
  /** View mode fixes both panes, so the sidebar toggle and shortcut are off. */
  const viewMode = (): boolean => {
    const id = projectId();
    return id !== undefined && projectMode(id) === "view";
  };
  /** The project this window shows; its status drives the run control. */
  const currentProject = createMemo(() => {
    const id = projectId();
    return id === undefined ? undefined : store.project(id);
  });
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  const shortcutLabel = mac ? "⌘B" : "Ctrl+B";
  /** The sidebar toggle stays in place, disabled where the sidebar cannot show. */
  const sidebarDisabled = (): boolean => !projectView() || viewMode();

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!projectView() || viewMode() || !isSidebarShortcut(event, mac)) return;
      event.preventDefault();
      toggleLeftSidebar();
    };
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown));
  });

  createEffect(() => {
    // Artifact windows only show the artifact; they do not need project logs.
    store.setLogProject(artifactName() === undefined ? projectId() : undefined);
  });

  createEffect(() => {
    const id = projectId();
    if (id === undefined) {
      document.title = "Ballast";
      return;
    }
    const project = store.project(id);
    const current = section();
    if (current !== undefined) {
      document.title =
        project === undefined
          ? `${sectionTitle[current]} — Ballast`
          : `${sectionTitle[current]} — ${project.name} — Ballast`;
      return;
    }
    const name = artifactName();
    if (name !== undefined) {
      const artifact = store.artifacts(id).find((entry) => entry.name === name);
      const label = artifact?.title ?? artifact?.name ?? name;
      document.title =
        project === undefined
          ? `${label} — Ballast`
          : `${label} — ${project.name} — Ballast`;
      return;
    }
    document.title = project === undefined ? "Ballast" : `${project.name} — Ballast`;
  });

  createEffect(() => {
    if (bridge === undefined) return;
    const projects = store.projects().map((project) => ({
      id: project.id,
      name: project.name,
    }));
    void bridge.projects.setMenu(projects);
  });

  const openHome = (route: HomeRoute): void => {
    if (bridge !== undefined) {
      void bridge.windows.openHome(route);
      return;
    }
    navigate(route === "projects" ? "/projects" : `/${route}`);
  };

  /** The selected top-bar tab: a persisted mode, or the Connections route. */
  const selectedTab = (): ProjectTab =>
    section() === "connections" ? "connections" : projectMode(projectId() ?? "");

  // Connections replaces the project view in place; the route keeps the
  // project id, so the window stays scoped to its project.
  const selectTab = (tab: ProjectTab): void => {
    const id = projectId();
    if (id === undefined) return;
    if (tab === "connections") {
      navigate(projectSectionPath(id, "connections"));
      return;
    }
    setProjectMode(id, tab);
    if (section() !== undefined) navigate(projectPath(id));
  };

  /**
   * Switch this window to a project. In the desktop app main re-scopes the
   * window (title, record, restore) or focuses the window already showing
   * it, so windows stay one per project.
   */
  const selectProject = async (
    target: string,
    options: { readonly newWindow: boolean },
  ): Promise<void> => {
    if (bridge !== undefined && options.newWindow) {
      await bridge.windows.openProjectWindow(target, { newWindow: true });
      return;
    }
    if (target === projectId()) {
      navigate(projectPath(target));
      return;
    }
    if (bridge !== undefined) {
      try {
        const result = await bridge.windows.rescopeProject(target);
        if (result.outcome === "focused") return;
      } catch {
        return;
      }
    }
    navigate(projectPath(target));
  };

  /**
   * An issue picked in the status popover. Connection issues open
   * Connections; everything else is shown by the project view.
   */
  const openIssue = (issue: ProjectIssue): void => {
    const id = projectId();
    if (id === undefined) return;
    const target = issueTarget(issue);
    if (target.kind === "none") return;
    if (target.kind === "connection") {
      focusConnection(target.connectionId);
      navigate(projectSectionPath(id, "connections"));
      return;
    }
    requestProjectIntent(id, { kind: "target", target });
    if (section() !== undefined) navigate(projectPath(id));
  };

  const reconnecting = (): boolean => store.watchStatus() === "reconnecting";
  const attention = (): number =>
    store.connections().filter((connection) => connectionNeedsAttention(connection)).length;
  const serviceTone = () =>
    reconnecting() ? "warning" : store.watchStatus() === "live" ? "success" : "info";

  // The project window's bar sits on the window background with no rule
  // under it; the panes below are raised surfaces (as in OpenCode's desktop app).
  // Its three columns are the project with its issues and Start/Stop, the mode
  // tabs, and Share with the sidebar toggle; equal side columns keep the tabs
  // centred with the run controls against their left edge.
  const barClass = (variant: "project" | "artifact"): string =>
    cx(
      "relative h-[34px] shrink-0 items-center gap-2 bg-rail pt-1.5 pr-2",
      variant === "artifact"
        ? "flex border-b border-edge"
        : "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]",
      inset ? "titlebar-drag" : "pl-2",
    );
  const barStyle = (): JSX.CSSProperties | undefined =>
    inset ? { "padding-left": `${TRAFFIC_LIGHT_INSET}px` } : undefined;

  // The bar is assembled from these parts; every view shows all of them, so
  // only their availability changes from view to view.
  const sidebarToggle = (): JSX.Element => (
    <button
      type="button"
      data-testid="toggle-left-sidebar"
      aria-label={leftSidebarHidden() ? "Show sidebar" : "Hide sidebar"}
      aria-pressed={!leftSidebarHidden()}
      aria-keyshortcuts={mac ? "Meta+B" : "Control+B"}
      title={
        sidebarDisabled()
          ? "The sidebar is available in Develop"
          : `${leftSidebarHidden() ? "Show sidebar" : "Hide sidebar"} (${shortcutLabel})`
      }
      disabled={sidebarDisabled()}
      class="grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-body disabled:opacity-40"
      onClick={toggleLeftSidebar}
    >
      <PanelLeftIcon size={15} />
    </button>
  );

  const switcher = (): JSX.Element => (
    <ProjectSwitcher
      projectId={projectId() ?? ""}
      onAllProjects={() => openHome("projects")}
      onNewProject={() => setCreating(true)}
      onConnectAgent={() => setConnectingAgent(true)}
    />
  );

  /** The status word or issue count; nothing while the project runs cleanly. */
  const status = (): JSX.Element => (
    <Show when={currentProject()}>
      {(project) => <ProjectStatusButton project={project()} onSelect={openIssue} />}
    </Show>
  );

  const modes = (): JSX.Element => (
    <ProjectModeTabs
      selected={selectedTab()}
      attention={attention()}
      onSelect={selectTab}
    />
  );

  /**
   * Start/Stop acts on the project from every view. Set up… needs the project
   * workspace, so it asks for it and switches back to the project view.
   */
  const runProject = (): void => {
    const id = projectId();
    const summary = currentProject();
    if (id === undefined || summary === undefined) return;
    switch (projectAction(summary.status)) {
      case "stop":
        void store.stopProject(id);
        return;
      case "start":
        void store.startProject(id);
        return;
      case "set-up":
        requestProjectIntent(id, { kind: "set-up" });
        if (section() !== undefined) navigate(projectPath(id));
        return;
    }
  };

  const runControl = (): JSX.Element => {
    const id = projectId() ?? "";
    const projectStatus = (): ProjectStatus => currentProject()?.status ?? "stopped";
    return (
      <RunButton
        action={projectAction(projectStatus())}
        canRestart={canRestart(projectStatus())}
        loading={store.isPending(`project:${id}:start`) || store.isPending(`project:${id}:stop`)}
        restarting={store.isPending(`project:${id}:restart`)}
        disabled={currentProject() === undefined}
        onAction={runProject}
        onRestart={() => void store.restartProject(id)}
      />
    );
  };

  /** Share acts on the project, so it stays available in every view. */
  const shareControl = (): JSX.Element => <ShareButton project={currentProject()} />;

  /** Open writes to the project folder, so View mode keeps it dimmed. */
  const openControl = (): JSX.Element => (
    <OpenInButton
      projectId={projectId() ?? ""}
      projectName={currentProject()?.name ?? ""}
      disabled={viewMode() || currentProject() === undefined}
      disabledTitle={
        viewMode()
          ? "Open is available in Develop"
          : "Open is available once the project has loaded"
      }
    />
  );

  /** The project sidebar only exists in Develop, so every other view dims it. */
  const projectSidebarToggle = (): JSX.Element => (
    <button
      type="button"
      data-testid="toggle-project-sidebar"
      aria-label={projectSidebarCollapsed() ? "Show project sidebar" : "Hide project sidebar"}
      aria-expanded={!projectSidebarCollapsed()}
      title={
        sidebarDisabled()
          ? "The project sidebar is available in Develop"
          : projectSidebarCollapsed()
            ? "Show project sidebar"
            : "Hide project sidebar"
      }
      disabled={sidebarDisabled()}
      class="grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-body disabled:opacity-40"
      onClick={toggleProjectSidebar}
    >
      <PanelRightIcon size={15} />
    </button>
  );

  /**
   * Issues and Start/Stop sit against the tabs' left edge, Share against their
   * right; Open and the project sidebar toggle hold the far end of the bar.
   * Every control stays in place in every view; only its availability changes.
   */
  const projectBar = (): JSX.Element => (
    <header data-testid="top-bar" data-variant="project" class={barClass("project")} style={barStyle()}>
      <div class="flex min-w-0 items-center gap-1">
        {sidebarToggle()}
        {switcher()}
        <span class="min-w-1 flex-1" />
        {status()}
        {runControl()}
      </div>
      <div data-testid="top-bar-center" class="flex items-center justify-center">
        {modes()}
      </div>
      <div class="flex min-w-0 items-center gap-1">
        {shareControl()}
        <span class="min-w-1 flex-1" />
        {openControl()}
        {projectSidebarToggle()}
      </div>
    </header>
  );

  const content = (): JSX.Element => (
    <Show
      when={store.snapshot() !== undefined}
      fallback={
        <Show
          when={reconnecting()}
          fallback={
            <div class="flex items-center gap-2 p-6 text-[12px] text-muted">
              <Spinner size={12} /> Loading…
            </div>
          }
        >
          <ConnectionFailed />
        </Show>
      }
    >
      {props.children}
    </Show>
  );

  const reconnectBanner = (): JSX.Element => (
    <Show when={reconnecting() && store.snapshot() !== undefined}>
      <div class="flex items-center gap-2 border-b border-edge bg-rail px-6 py-1.5 text-[11px] text-warning">
        <Spinner size={10} />
        <span>Connection lost. Showing the last state and reconnecting…</span>
      </div>
    </Show>
  );

  return (
    <div
      class={cx("flex h-full min-h-0 text-body", projectWindow() && artifactName() === undefined ? "bg-rail" : "bg-canvas")}
      data-testid="app-shell"
    >
      <Show
        when={projectWindow()}
        fallback={
          <Show
            when={location.pathname !== ONBOARDING_PATH}
            fallback={
              // Onboarding takes the whole home window; it has its own Skip.
              <div class="flex min-w-0 flex-1 flex-col">
                <Show when={inset}>
                  <div class="titlebar-drag h-[28px] shrink-0" aria-hidden="true" />
                </Show>
                {reconnectBanner()}
                <main class="min-h-0 flex-1 overflow-y-auto">{content()}</main>
              </div>
            }
          >
            <aside class="flex w-[204px] shrink-0 flex-col border-r border-edge bg-rail">
              <div
                class={cx("flex items-baseline gap-2", inset ? "titlebar-drag h-14 items-end pb-3" : "px-4 pb-4 pt-5")}
                style={inset ? { "padding-left": `${TRAFFIC_LIGHT_INSET}px` } : undefined}
              >
                <span class="text-[15px] font-medium tracking-[-0.03em] text-strong">ballast</span>
                <span class="text-[10px] text-faint">agent</span>
              </div>

              <nav class="space-y-0.5 px-2">
                <For each={nav}>
                  {(item) => {
                    const active = (): boolean => item.active(location.pathname);
                    return (
                      <A
                        href={item.href}
                        data-testid={`nav-${item.label.toLowerCase()}`}
                        class={cx(
                          "flex h-7 items-center gap-2 rounded-md px-2 text-[13px] transition-colors",
                          active()
                            ? "bg-[var(--v2-background-bg-layer-02)] text-strong"
                            : "text-muted hover:bg-hover hover:text-body",
                        )}
                      >
                        <item.icon size={14} class={active() ? "text-body" : "text-faint"} />
                        <span class="flex-1">{item.label}</span>
                        <Show when={item.route === "connections" && attention() > 0}>
                          <span
                            class="size-1.5 rounded-full bg-warning"
                            aria-label="needs attention"
                          />
                        </Show>
                      </A>
                    );
                  }}
                </For>
              </nav>

              <div class="mt-auto px-4 py-3">
                <div class="flex items-center gap-2 text-[11px] text-faint">
                  <StatusDot tone={serviceTone()} pulse={reconnecting()} />
                  <span>{reconnecting() ? "Reconnecting" : "Connected"}</span>
                  <span class="ml-auto truncate font-mono" title={store.transport.note}>
                    {store.transport.label}
                  </span>
                </div>
                <Show when={store.info()}>
                  {(info) => (
                    <p class="mt-1 truncate font-mono text-[10px] text-faint">
                      {info().version}
                    </p>
                  )}
                </Show>
              </div>
            </aside>

            <div class="flex min-w-0 flex-1 flex-col">
              <Show when={inset}>
                <div class="titlebar-drag h-[24px] shrink-0" aria-hidden="true" />
              </Show>
              {reconnectBanner()}
              <main class="min-h-0 flex-1 overflow-y-auto">
                <div class={cx("mx-auto w-full max-w-[880px] px-8", inset ? "pb-8 pt-2" : "py-8")}>
                  {content()}
                </div>
              </main>
            </div>
          </Show>
        }
      >
        <div class="flex min-w-0 flex-1 flex-col">
          <Show
            when={artifactName() === undefined}
            fallback={
              // Pop-out artifact windows only name what they show.
              <header data-testid="top-bar" data-variant="artifact" class={barClass("artifact")} style={barStyle()}>
                <span class="min-w-0 truncate text-[12px] font-medium text-strong" data-testid="top-bar-artifact">
                  {store.artifacts(projectId() ?? "").find((entry) => entry.name === artifactName())
                    ?.title ?? artifactName()}
                </span>
                <span class="shrink-0 text-faint">·</span>
                <span class="min-w-0 truncate text-[12px] text-muted" data-testid="top-bar-project">
                  {store.project(projectId() ?? "")?.name ?? ""}
                </span>
              </header>
            }
          >
            {projectBar()}
          </Show>
          {reconnectBanner()}
          <main class="min-h-0 flex-1 overflow-hidden">
            <div class="h-full min-h-0">{content()}</div>
          </main>
        </div>
      </Show>

      <Show when={connectingAgent() ? store.project(projectId() ?? "") : undefined}>
        {(project) => (
          <AgentSetupDialog
            projectId={project().id}
            projectName={project().name}
            onClose={() => setConnectingAgent(false)}
          />
        )}
      </Show>

      <Show when={creating()}>
        <NewProjectDialog
          onClose={() => setCreating(false)}
          onCreated={(detail) => {
            setCreating(false);
            void selectProject(detail.summary.id, { newWindow: false });
          }}
        />
      </Show>
    </div>
  );
};

const ConnectionFailed = (): JSX.Element => {
  const store = useAgent();
  return (
    <div class="py-20 text-center" data-testid="agent-unavailable">
      <p class="text-[13px] font-medium text-strong">Can't reach the Ballast agent</p>
      <p class="mx-auto mt-1 max-w-sm text-[12px] text-muted">
        Trying to connect to {store.transport.label}. Start the service and try again.
      </p>
      <Show when={store.transport.rpcUrl}>
        <p class="mx-auto mt-3 max-w-md break-all font-mono text-[10px] text-faint">
          {store.transport.rpcUrl}
        </p>
      </Show>
      <div class="mt-5 flex items-center justify-center gap-2">
        <Button size="normal" variant="neutral" onClick={() => void store.refresh()}>
          Retry
        </Button>
      </div>
    </div>
  );
};
