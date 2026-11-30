import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import type { JSX } from "solid-js";
import type { CloudLoginSession } from "@ballast/agent-protocol";

import { useAgent } from "../state/context.tsx";
import { getDesktopBridge } from "../bridge.ts";
import type { ServiceAction, ServiceStatus } from "../bridge.ts";
import { formatDateTime, formatDuration } from "../lib/format.ts";
import { ExternalLinkIcon } from "../ui/icons.tsx";
import {
  Button,
  ConfirmDialog,
  Field,
  PageHeader,
  Section,
  Status,
  TextInput,
  cx,
} from "../ui/primitives.tsx";
import { toast } from "../ui/toast.tsx";
import { SharingSection } from "./settings/SharingSection.tsx";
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

export const SettingsScreen = (): JSX.Element => {
  const store = useAgent();
  const bridge = getDesktopBridge();
  const [desktopStatus, setDesktopStatus] = createSignal<ServiceStatus>();
  const [desktopBusy, setDesktopBusy] = createSignal<"restart" | "stop">();
  const [stopOpen, setStopOpen] = createSignal(false);
  const [unpairOpen, setUnpairOpen] = createSignal(false);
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
  // Decision 0018: the machine token also covers publishing. A session issued
  // before that scope existed has to sign in again before Sharing lights up.
  const sharesEnabled = (): boolean => cloud()?.token?.scopes.includes("shares:write") ?? false;
  const needsSharingScope = (): boolean =>
    cloud()?.state === "signed-in" && !sharesEnabled();

  return (
    <div>
      <PageHeader title="Settings" description="Service, cloud and appearance." />

      <Section title="Service">
        <Show
          when={desktopStatus()}
          fallback={
            <div class="border-t border-edge">
              <SettingRow label="Version">
                <span class="font-mono">{store.info()?.version ?? "—"}</span>
              </SettingRow>
              <SettingRow label="API">
                <span class="font-mono">{store.info()?.apiVersion ?? "—"}</span>
              </SettingRow>
              <SettingRow label="Process">
                <span class="font-mono">
                  {store.info()?.pid ?? "—"} · {store.info()?.platform ?? "—"}/
                  {store.info()?.arch ?? "—"}
                </span>
              </SettingRow>
              <SettingRow label="Uptime">
                {store.health() === undefined ? "—" : formatDuration(store.health()?.uptimeMs ?? 0)}
              </SettingRow>
              <SettingRow label="Transport">
                <span class="font-mono">{store.transport.label}</span>
              </SettingRow>
              <SettingRow label="Data">
                <span class="truncate font-mono text-[11px]">{store.info()?.dataDir ?? "—"}</span>
              </SettingRow>
            </div>
          }
        >
          {(status) => (
            <div class="border-t border-edge">
              <SettingRow label="State">
                <Status
                  tone={
                    status().running
                      ? "success"
                      : status().phase === "error"
                        ? "danger"
                        : "neutral"
                  }
                >
                  {status().phase}
                </Status>
              </SettingRow>
              <SettingRow label="Running">
                {status().running ? "yes" : "no"}
              </SettingRow>
              <SettingRow label="Version">
                <span class="font-mono">
                  {status().runningVersion ??
                    status().builtVersion ??
                    store.info()?.version ??
                    "—"}
                </span>
              </SettingRow>
              <SettingRow label="Transport">
                <span class="font-mono">{store.transport.label}</span>
              </SettingRow>
              <SettingRow label="Data">
                <span class="truncate font-mono text-[11px]">{status().paths.dataDir}</span>
              </SettingRow>
            </div>
          )}
        </Show>
        <div class="mt-3 flex flex-wrap items-center gap-2">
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
            onClick={() => setStopOpen(true)}
          >
            Stop service
          </Button>
        </div>
      </Section>

      <SharingSection />

      <Section
        title="Cloud"
        description="Sign in once to use Ballast's Twitch app, cloud webhooks, the event relay and sharing to the Ballast cloud."
      >
        <div class="border-t border-edge">
          <SettingRow label="State">
            <Status tone={cloud()?.state === "signed-in" ? "success" : "neutral"}>
              {cloud()?.state ?? "unknown"}
            </Status>
          </SettingRow>
          <Show when={cloud()?.account}>
            {(account) => (
              <SettingRow label="Account">
                <span class="font-mono">@{account().login}</span>
              </SettingRow>
            )}
          </Show>
          <Show when={cloud()?.machine}>
            {(machine) => (
              <SettingRow label="Machine">{machine().name}</SettingRow>
            )}
          </Show>
          <Show when={cloud()?.signedInAt}>
            {(signedInAt) => (
              <SettingRow label="Signed in">{formatDateTime(signedInAt())}</SettingRow>
            )}
          </Show>
          <Show when={cloud()?.token}>
            {(token) => (
              <SettingRow label="Token expires">
                {formatDateTime(token().expiresAt)}
              </SettingRow>
            )}
          </Show>
        </div>

        <Show
          when={cloud()?.state === "signed-in"}
          fallback={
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
                variant="neutral"
                data-testid="cloud-begin"
                loading={store.isPending("cloud:begin")}
                onClick={() => void beginPairing()}
              >
                Sign in
              </Button>
            </div>
          }
        >
          <div class="mt-3 space-y-2">
            <Show when={needsSharingScope()}>
              <div class="rounded-md border border-edge bg-layer px-3 py-2.5">
                <p class="text-[12px] text-warning">
                  Signing in again is needed before this machine can publish to the Ballast cloud:
                  this session predates sharing.
                </p>
                <div class="mt-2 flex items-center gap-2">
                  <Button
                    variant="neutral"
                    size="small"
                    data-testid="cloud-begin-sharing"
                    loading={store.isPending("cloud:begin")}
                    onClick={() => void beginPairing()}
                  >
                    Sign in again
                  </Button>
                </div>
              </div>
            </Show>
            <div class="flex items-center gap-2">
              <Button
                variant="ghost"
                data-testid="cloud-unpair"
                onClick={() => setUnpairOpen(true)}
              >
                Sign out
              </Button>
            </div>
          </div>
        </Show>
        <Show when={session()}>
          {(login) => (
            <div class="mt-3 rounded-md border border-edge bg-layer px-3 py-2.5">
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
                Open the page on any device, sign in with Anomaly and approve this machine.
                This also signs it in for sharing to the Ballast cloud.
              </p>
            </div>
          )}
        </Show>
      </Section>

      <Section title="Appearance">
        <div class="flex items-center gap-1 border-t border-edge pt-3">
          <For each={themeOptions}>
            {(option) => (
              <button
                type="button"
                data-testid={`theme-${option.value}`}
                onClick={() => setThemeSetting(option.value)}
                class={cx(
                  "h-7 rounded-md px-3 text-[12px] transition-colors",
                  themeSetting() === option.value
                    ? "bg-hover text-strong"
                    : "text-muted hover:bg-hover hover:text-body",
                )}
              >
                {option.label}
              </button>
            )}
          </For>
        </div>
      </Section>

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

const SettingRow = (props: {
  readonly label: string;
  readonly children: JSX.Element;
}): JSX.Element => (
  <div class="flex min-h-9 items-center justify-between gap-6 border-b border-edge py-1.5 text-[12px] last:border-b-0">
    <span class="text-muted">{props.label}</span>
    <span class="min-w-0 text-right text-body">{props.children}</span>
  </div>
);
