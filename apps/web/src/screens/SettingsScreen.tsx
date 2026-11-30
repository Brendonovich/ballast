import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import type { JSX } from "solid-js";
import type { CloudLoginSession } from "@ballast/agent-protocol";

import { useAgent } from "../state/context.tsx";
import { getDesktopBridge } from "../bridge.ts";
import type { ServiceAction, ServiceStatus } from "../bridge.ts";
import { formatDuration } from "../lib/format.ts";
import { ChevronDownIcon, ExternalLinkIcon } from "../ui/icons.tsx";
import type { Tone } from "../ui/primitives.tsx";
import {
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  PageHeader,
  Status,
  TextInput,
  cx,
} from "../ui/primitives.tsx";
import { toast } from "../ui/toast.tsx";
import { SharingDetails } from "./settings/SharingSection.tsx";
import { setThemeSetting, themeSetting } from "../ui/theme.ts";
import type { ThemeSetting } from "../ui/theme.ts";

const themeOptions: ReadonlyArray<{ readonly value: ThemeSetting; readonly label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const machineNameKey = "ballast.machineName";

const readMachineName = (): string => {
  if (typeof window === "undefined") return "Studio PC";
  try {
    return window.localStorage.getItem(machineNameKey) ?? "Studio PC";
  } catch {
    return "Studio PC";
  }
};

const rememberMachineName = (value: string): void => {
  try {
    window.localStorage.setItem(machineNameKey, value);
  } catch {
    // Non-critical.
  }
};

const rowClass =
  "flex min-h-11 w-full items-center gap-3 border-b border-edge px-2 text-left last:border-b-0";

/** One line of a settings list: a label, a compact value, and an optional drill-in. */
const Row = (props: {
  readonly label: string;
  readonly value?: string;
  readonly onClick?: () => void;
  readonly children?: JSX.Element;
}): JSX.Element => {
  const inner = (
    <>
      <span class="shrink-0 text-[13px] text-body">{props.label}</span>
      <span class="ml-auto flex min-w-0 items-center justify-end gap-2">
        <Show when={props.value}>
          <span class="truncate text-[12px] text-muted">{props.value}</span>
        </Show>
        {props.children}
        <Show when={props.onClick}>
          <ChevronDownIcon size={12} class="shrink-0 -rotate-90 text-faint" />
        </Show>
      </span>
    </>
  );
  return (
    <Show
      when={props.onClick}
      fallback={<div class={rowClass}>{inner}</div>}
    >
      <button
        type="button"
        class={cx(rowClass, "transition-colors hover:bg-hover")}
        onClick={() => props.onClick?.()}
      >
        {inner}
      </button>
    </Show>
  );
};

export const SettingsScreen = (): JSX.Element => {
  const store = useAgent();
  const bridge = getDesktopBridge();
  const [desktopStatus, setDesktopStatus] = createSignal<ServiceStatus>();
  const [desktopBusy, setDesktopBusy] = createSignal<"restart" | "stop">();
  const [stopOpen, setStopOpen] = createSignal(false);
  const [unpairOpen, setUnpairOpen] = createSignal(false);
  const [serviceOpen, setServiceOpen] = createSignal(false);
  const [sharingOpen, setSharingOpen] = createSignal(false);
  const [machineName, setMachineName] = createSignal(readMachineName());
  const [session, setSession] = createSignal<CloudLoginSession>();

  onMount(() => {
    if (bridge === undefined) return;
    void bridge.service
      .status()
      .then(setDesktopStatus)
      .catch(() => setDesktopStatus(undefined));
    const unsubscribe = bridge.events.onServiceStatus(setDesktopStatus);
    onCleanup(unsubscribe);
  });

  const desktopAction = async (
    kind: "restart" | "stop",
    action: () => Promise<ServiceAction>,
    failure: string,
  ): Promise<boolean> => {
    if (bridge === undefined) return false;
    setDesktopBusy(kind);
    try {
      const result = await action();
      setDesktopStatus(result.status);
      if (!result.ok) {
        toast.error(failure, result.message ?? "The desktop app could not control the service.");
      }
      return result.ok;
    } catch (error) {
      toast.error(failure, error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setDesktopBusy(undefined);
    }
  };

  // Restart is stop + spawn, which only the desktop app (or CLI) can do.
  const restartService = async (): Promise<void> => {
    if (bridge === undefined) return;
    await desktopAction("restart", () => bridge.service.restart(), "Restart failed");
  };

  const stopService = async (): Promise<void> => {
    if (bridge !== undefined) {
      const ok = await desktopAction("stop", () => bridge.service.stop(), "Stop failed");
      if (ok) setStopOpen(false);
      return;
    }
    const ok = await store.shutdownService();
    if (ok) setStopOpen(false);
  };

  const beginPairing = async (): Promise<void> => {
    const machine = machineName().trim();
    if (machine === "") return;
    rememberMachineName(machine);
    const created = await store.beginCloudLogin(machine);
    if (created !== undefined) setSession(created);
  };

  const cloud = () => store.cloud();
  const signedIn = (): boolean => cloud()?.state === "signed-in";
  // Decision 0018: the machine token also covers publishing. A session issued
  // before that scope existed has to sign in again before Sharing lights up.
  const sharesEnabled = (): boolean => cloud()?.token?.scopes.includes("shares:write") ?? false;
  const needsSharingScope = (): boolean => signedIn() && !sharesEnabled();
  const cloudTone = (): Tone => {
    switch (cloud()?.state) {
      case "signed-in":
        return "success";
      case "error":
        return "danger";
      case "signing-in":
        return "warning";
      default:
        return "neutral";
    }
  };
  const cloudLabel = (): string => {
    switch (cloud()?.state) {
      case "signed-in":
        return "Connected";
      case "signing-in":
        return "Signing in";
      case "error":
        return "Error";
      default:
        return "Not signed in";
    }
  };

  const sharingSummary = (): string => {
    const status = store.shareServers();
    if (status === undefined) return "";
    const servers = status.servers;
    if (servers.length === 0) return "Not configured";
    if (servers.length > 1) return `${servers.length} servers`;
    const server = servers[0];
    if (server === undefined) return "Not configured";
    if (!server.viaCloud) return "1 server";
    if (server.projects === 0) return "Ballast cloud";
    return `Ballast cloud · ${server.projects === 1 ? "1 project" : `${server.projects} projects`}`;
  };

  const serviceRunning = (): boolean => desktopStatus()?.running ?? store.health() !== undefined;
  const servicePhase = (): string =>
    desktopStatus()?.phase ?? (serviceRunning() ? "running" : "unknown");
  const phaseLabel = (): string => {
    const phase = servicePhase();
    return phase.charAt(0).toUpperCase() + phase.slice(1);
  };
  const showCloudStatus = (): boolean =>
    cloud()?.state !== undefined && cloud()?.state !== "signed-out";
  const serviceVersion = (): string =>
    desktopStatus()?.runningVersion ?? desktopStatus()?.builtVersion ?? store.info()?.version ?? "—";
  const dataDir = (): string => desktopStatus()?.paths.dataDir ?? store.info()?.dataDir ?? "—";

  return (
    <div>
      <PageHeader title="Settings" />

      <div class="mt-6 rounded-lg border border-edge-strong bg-layer px-3 py-3">
        <div class="flex items-center gap-3">
          <Show when={cloud()?.account}>
            {(account) => (
              <span class="grid size-8 shrink-0 place-items-center rounded-full bg-layer-2 text-[12px] text-strong">
                {account().displayName.trim().charAt(0).toUpperCase() || "?"}
              </span>
            )}
          </Show>
          <div class="min-w-0">
            <p class="truncate text-[13px] text-strong">
              {cloud()?.account?.displayName ??
                (cloud()?.state === "signing-in" ? "Signing in…" : "Not signed in")}
            </p>
            <p class="truncate text-[11px] text-faint">
              {cloud()?.state === "signing-in"
                ? "Approve this machine in your browser"
                : cloud()?.account === undefined
                  ? "Twitch, webhooks, the relay and sharing"
                  : [
                    `@${cloud()?.account?.login ?? ""}`,
                    ...(cloud()?.machine === undefined ? [] : [cloud()?.machine?.name ?? ""]),
                  ].join(" · ")}
            </p>
          </div>
          <div class="ml-auto flex shrink-0 items-center gap-2">
            <Show when={showCloudStatus()}>
              <Status tone={cloudTone()}>{cloudLabel()}</Status>
            </Show>
            <Show when={signedIn()}>
              <Button
                variant="ghost"
                size="small"
                data-testid="cloud-unpair"
                onClick={() => setUnpairOpen(true)}
              >
                Sign out
              </Button>
            </Show>
          </div>
        </div>

        <Show when={cloud()?.state === "error" && cloud()?.error}>
          <p class="mt-2 text-[11px] text-danger">{cloud()?.error}</p>
        </Show>

        <Show when={!signedIn()}>
          <div class="mt-3 flex flex-wrap items-end gap-2">
            <Field label="Machine name" class="w-44">
              <TextInput
                data-testid="cloud-machine-name"
                value={machineName()}
                onInput={(event) => setMachineName(event.currentTarget.value)}
                placeholder="Studio PC"
              />
            </Field>
            <Button
              variant="primary"
              data-testid="cloud-begin"
              loading={store.isPending("cloud:begin")}
              onClick={() => void beginPairing()}
            >
              Sign in
            </Button>
          </div>
        </Show>

        <Show when={session()}>
          {(login) => (
            <div class="mt-3 rounded-md border border-edge bg-canvas px-3 py-2.5">
              <div class="flex items-center gap-2 text-[12px]">
                <span class="text-muted">Enter this code:</span>
                <span class="font-mono text-[14px] tracking-widest text-strong">
                  {login().userCode}
                </span>
                <a
                  href={login().verificationUriComplete ?? login().verificationUri}
                  target="_blank"
                  rel="noreferrer"
                  class="ml-auto inline-flex items-center gap-1 text-accent hover:underline"
                >
                  Open page <ExternalLinkIcon size={11} />
                </a>
              </div>
              <p class="mt-1 text-[11px] text-muted">
                Sign in with Anomaly and approve this machine. This also signs it in for
                sharing to the Ballast cloud.
              </p>
            </div>
          )}
        </Show>

        <Show when={needsSharingScope()}>
          <div class="mt-3 rounded-md border border-edge bg-canvas px-3 py-2.5">
            <p class="text-[12px] text-warning">
              Signing in again is needed before this machine can publish to the Ballast cloud:
              this session predates sharing.
            </p>
            <Button
              variant="neutral"
              size="small"
              class="mt-2"
              data-testid="cloud-begin-sharing"
              loading={store.isPending("cloud:begin")}
              onClick={() => void beginPairing()}
            >
              Sign in again
            </Button>
          </div>
        </Show>
      </div>

      <div class="mt-2 border-t border-edge">
        <Row label="Sharing" value={sharingSummary()} onClick={() => setSharingOpen(true)} />
        <Row label="Appearance">
          <span class="flex items-center gap-0.5">
            <For each={themeOptions}>
              {(option) => (
                <button
                  type="button"
                  data-testid={`theme-${option.value}`}
                  class={cx(
                    "h-6 rounded-md px-2.5 text-[12px] transition-colors",
                    themeSetting() === option.value
                      ? "bg-layer-2 text-strong"
                      : "text-muted hover:bg-hover hover:text-body",
                  )}
                  onClick={() => setThemeSetting(option.value)}
                >
                  {option.label}
                </button>
              )}
            </For>
          </span>
        </Row>
        <Row label="Service" value={phaseLabel()} onClick={() => setServiceOpen(true)} />
      </div>

      <div class="mt-5 flex items-center gap-2 text-[11px] text-faint">
        <span class="truncate font-mono">{serviceVersion()}</span>
        <span>·</span>
        <button type="button" class="hover:underline" onClick={() => setServiceOpen(true)}>
          Diagnostics
        </button>
      </div>

      <Show when={sharingOpen()}>
        <Dialog
          title="Sharing"
          description="Projects publish under your cloud account; custom servers ask separately."
          width="lg"
          onClose={() => setSharingOpen(false)}
        >
          <SharingDetails
            onCloudSignIn={() => {
              setSharingOpen(false);
              void beginPairing();
            }}
          />
        </Dialog>
      </Show>

      <Show when={serviceOpen()}>
        <Dialog
          title="Service"
          description={`${serviceVersion()} · ${store.info()?.platform ?? "—"}/${store.info()?.arch ?? "—"}`}
          width="sm"
          onClose={() => setServiceOpen(false)}
          footer={
            <>
              <Show when={bridge !== undefined}>
                <Button
                  variant="neutral"
                  data-testid="service-restart"
                  loading={desktopBusy() === "restart"}
                  onClick={() => void restartService()}
                >
                  Restart
                </Button>
              </Show>
              <Button
                variant="ghost"
                data-testid="service-stop"
                onClick={() => {
                  setServiceOpen(false);
                  setStopOpen(true);
                }}
              >
                Stop service
              </Button>
            </>
          }
        >
          <div class="border-t border-edge">
            <Row label="State">
              <Status
                tone={serviceRunning() ? "success" : servicePhase() === "error" ? "danger" : "neutral"}
              >
                {phaseLabel()}
              </Status>
            </Row>
            <Row
              label="Uptime"
              value={
                store.health() === undefined ? "—" : formatDuration(store.health()?.uptimeMs ?? 0)
              }
            />
            <Row label="Transport" value={store.transport.label} />
            <Row label="Process">
              <span class="truncate text-[12px] text-muted">
                {store.info()?.pid ?? "—"} · {store.info()?.platform ?? "—"}/
                {store.info()?.arch ?? "—"}
              </span>
            </Row>
            <Row label="Data">
              <span class="truncate font-mono text-[11px] text-muted" title={dataDir()}>
                {dataDir()}
              </span>
            </Row>
          </div>
        </Dialog>
      </Show>

      <Show when={stopOpen()}>
        <ConfirmDialog
          title="Stop the service?"
          description="Workers, connections and the cloud relay close. Projects resume when it starts again."
          confirmLabel="Stop"
          pending={desktopBusy() === "stop" || store.isPending("service:shutdown")}
          onCancel={() => setStopOpen(false)}
          onConfirm={() => void stopService()}
        />
      </Show>

      <Show when={unpairOpen()}>
        <ConfirmDialog
          title="Sign out of the cloud?"
          description="The machine token is removed and cloud mode stops. Local connections keep working."
          confirmLabel="Sign out"
          pending={store.isPending("cloud:sign-out")}
          onCancel={() => setUnpairOpen(false)}
          onConfirm={() => {
            void store.signOutCloud().then((result) => {
              if (result !== undefined) setUnpairOpen(false);
            });
          }}
        />
      </Show>
    </div>
  );
};
