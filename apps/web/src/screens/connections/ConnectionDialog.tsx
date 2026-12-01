import { For, Show, createEffect, createMemo, createSignal, onMount } from "solid-js";
import type { JSX } from "solid-js";
import type {
  CloudLoginSession,
  ConnectionAuth,
  ConnectionField,
  ConnectionMode,
  ConnectionSummary,
  PermissionStatus,
} from "@ballast/agent-protocol";
import { valueOf } from "@ballast/agent-protocol";

import { useAgent } from "../../state/context.tsx";
import { openExternal } from "../../lib/open-external.ts";
import {
  connectionStatusLabel,
  connectionStatusTone,
  integrationName,
} from "../../lib/format.ts";
import { readMachineName, rememberMachineName } from "../../lib/machine-name.ts";
import { CopyIcon, ExternalLinkIcon } from "../../ui/icons.tsx";
import {
  Button,
  Dialog,
  Field,
  IconButton,
  SelectInput,
  Status,
  TextInput,
} from "../../ui/primitives.tsx";

type BrowserAuth = Extract<ConnectionAuth, { readonly _tag: "browser" }>;
type DeviceAuth = Extract<ConnectionAuth, { readonly _tag: "device-code" }>;
type NoneAuth = Extract<ConnectionAuth, { readonly _tag: "none" }>;

const asBrowser = (auth: ConnectionAuth | undefined): BrowserAuth | undefined =>
  auth !== undefined && auth._tag === "browser" ? auth : undefined;
const asDevice = (auth: ConnectionAuth | undefined): DeviceAuth | undefined =>
  auth !== undefined && auth._tag === "device-code" ? auth : undefined;
const asNone = (auth: ConnectionAuth | undefined): NoneAuth | undefined =>
  auth !== undefined && auth._tag === "none" ? auth : undefined;

const modeLabels: Record<ConnectionMode, string> = {
  auto: "Auto",
  cloud: "Cloud",
  "local-app": "Own app",
};

const parseMode = (value: string): ConnectionMode =>
  value === "cloud" || value === "local-app" ? value : "auto";

const fieldValue = (connection: ConnectionSummary, field: ConnectionField): string =>
  valueOf(connection.values, field.key)?.value ?? "";

const fieldIsSet = (connection: ConnectionSummary, field: ConnectionField): boolean =>
  valueOf(connection.values, field.key)?.isSet === true;

const titleFor = (connection: ConnectionSummary): string => {
  const integration = integrationName(connection.integration);
  return connection.label === integration ? integration : `${integration} · ${connection.label}`;
};

export const ConnectionDialog = (props: {
  readonly connection: ConnectionSummary | undefined;
  readonly initialIntegration?: string;
  readonly permission: PermissionStatus | undefined;
  readonly requestingPermission: boolean;
  readonly hasBridge: boolean;
  readonly onRequestAccessibility: () => void;
  readonly onClose: () => void;
  readonly onCreated?: (connection: ConnectionSummary) => void;
  /** Present when this instance may be deleted; bound instances omit it. */
  readonly onDelete?: (() => void) | undefined;
}): JSX.Element => {
  const store = useAgent();
  const [createdId, setCreatedId] = createSignal<string>();
  const [integration, setIntegration] = createSignal(
    props.connection?.integration ?? props.initialIntegration ?? "",
  );
  const [label, setLabel] = createSignal(props.connection?.label ?? "");
  const [mode, setMode] = createSignal<ConnectionMode>(props.connection?.mode ?? "auto");
  const [drafts, setDrafts] = createSignal<Readonly<Record<string, string>>>({});
  const [auth, setAuth] = createSignal<ConnectionAuth>();
  const [error, setError] = createSignal<string>();
  const [cloudLogin, setCloudLogin] = createSignal<CloudLoginSession>();
  const [cloudAuthPending, setCloudAuthPending] = createSignal(false);
  const [machineName, setMachineName] = createSignal(readMachineName());

  const active = (): ConnectionSummary | undefined => {
    if (props.connection !== undefined) {
      return store.connection(props.connection.id) ?? props.connection;
    }
    const id = createdId();
    return id === undefined ? undefined : store.connection(id);
  };
  const isNew = (): boolean => active() === undefined;
  const activeIntegration = (): string => active()?.integration ?? integration();
  const definition = () =>
    store.integrations().find((entry) => entry.integration === activeIntegration());
  const allowedModes = (): ReadonlyArray<ConnectionMode> => {
    const modes = definition()?.modes ?? [];
    if (modes.length > 0) return modes;
    const current = active();
    return current === undefined ? ["auto"] : [current.mode];
  };

  const visibleFields = (): ReadonlyArray<ConnectionField> => {
    const current = active();
    const fields = current?.fields ?? definition()?.fields ?? [];
    return fields.filter((field) => {
      if (activeIntegration() === "keyboard" && field.key === "permission") return false;
      if (activeIntegration() !== "twitch") return true;
      if (mode() === "cloud") return false;
      return field.key !== "connection";
    });
  };

  const fillDrafts = (current: ConnectionSummary | undefined): void => {
    const next: Record<string, string> = {};
    for (const field of current?.fields ?? definition()?.fields ?? []) {
      next[field.key] = current === undefined ? "" : fieldValue(current, field);
    }
    setDrafts(next);
  };

  let initializedId: string | undefined;
  createEffect(() => {
    const current = props.connection;
    if (current !== undefined && initializedId === current.id) return;
    initializedId = current?.id;
    setLabel(current?.label ?? "");
    setMode(current?.mode ?? "auto");
    fillDrafts(current);
    setAuth(undefined);
    setError(undefined);
  });

  onMount(() => {
    if (store.integrations().length === 0) void store.loadIntegrations();
  });

  createEffect(() => {
    if (activeIntegration() !== "twitch" || mode() !== "cloud") return;
    if (store.cloud()?.state !== "signed-in") return;
    void store.loadCloudAccounts();
  });

  createEffect(() => {
    if (activeIntegration() !== "twitch" || mode() !== "cloud") return;
    const accounts = store.cloudAccounts();
    if (accounts.length !== 1) return;
    if ((drafts()["connection"] ?? "") !== "") return;
    const only = accounts[0];
    if (only === undefined) return;
    setDrafts((current) => ({ ...current, connection: only.id }));
  });

  createEffect(() => {
    if (active() !== undefined) return;
    const loaded = store.integrations();
    if (loaded.length === 0) return;
    const current = definition();
    if (current === undefined) {
      setIntegration(loaded[0]?.integration ?? "");
      return;
    }
    fillDrafts(undefined);
    setAuth(undefined);
    const first = current.modes[0];
    if (first !== undefined) setMode(first);
  });

  const saving = (): boolean => {
    const current = active();
    return current === undefined
      ? store.isPending("connection:create")
      : store.isPending(`connection:${current.id}:update`) ||
          store.isPending(`connection:${current.id}:connect`) ||
          store.isPending(`connection:${current.id}`) ||
          store.isPending(`connection:${current.id}:auth`);
  };

  const selectedCloudAccount = () => {
    const value = drafts()["connection"] ?? "";
    return store
      .cloudAccounts()
      .find((account) => account.id === value || account.login === value);
  };

  const linkAnotherAccount = async (): Promise<void> => {
    // Linking an account belongs to the cloud, not to one connection: the Add
    // connection dialog has no connection yet and still needs this button.
    const current = active();
    const scopes =
      current === undefined
        ? []
        : [...new Set([...(current.scopes.granted ?? []), ...(current.scopes.required ?? [])])];
    setError(undefined);
    // Reserve the tab while the click still counts as a user gesture: browsers
    // drop transient activation across the auth round-trip and then block the
    // popup, which leaves the click looking like a no-op. The desktop shell
    // denies this blank popup and `openExternal` below opens the system browser.
    const reserved = window.open("", "_blank");
    const result = await store.beginCloudTwitchAuth(scopes);
    if (result === undefined) {
      reserved?.close();
      setError(store.lastActionError() ?? "Could not start linking another account.");
      return;
    }
    // Keep the URL in the dialog too, so a blocked popup still leaves an
    // "Open page" link and the check-again button.
    setAuth(result);
    if (result._tag !== "browser") {
      reserved?.close();
      return;
    }
    if (reserved !== null) reserved.location.href = result.url;
    else openExternal(result.url);
  };

  const cloudSignedIn = (): boolean => store.cloud()?.state === "signed-in";

  /** A Twitch cloud authorization needs this machine's cloud sign-in first. */
  const cloudAuthBlocked = (): boolean =>
    activeIntegration() === "twitch" && mode() === "cloud" && !cloudSignedIn();

  /** The code this dialog is showing while the machine waits for approval. */
  const cloudSignInCode = (): CloudLoginSession | undefined =>
    cloudAuthBlocked() && store.cloud()?.state === "signing-in"
      ? cloudLogin()
      : undefined;

  const beginCloudSignIn = async (continueAuth: boolean): Promise<void> => {
    setError(undefined);
    if (continueAuth) setCloudAuthPending(true);
    if (store.isPending("cloud:begin")) return;
    // A code is already on screen and waiting for the person at the browser.
    if (cloudLogin() !== undefined && store.cloud()?.state === "signing-in") return;
    const machine = machineName().trim();
    if (machine === "") {
      setCloudAuthPending(false);
      setError("Enter a machine name first.");
      return;
    }
    rememberMachineName(machine);
    const created = await store.beginCloudLogin(machine);
    if (created === undefined) {
      setCloudAuthPending(false);
      setError(store.lastActionError() ?? "Could not start the Ballast cloud sign-in.");
      return;
    }
    setCloudLogin(created);
  };

  const cloudSelectionReady = (): boolean => {
    if (activeIntegration() !== "twitch" || mode() !== "cloud") return true;
    if (!cloudSignedIn()) return false;
    return selectedCloudAccount() !== undefined;
  };

  const isFieldStored = (field: ConnectionField): boolean => {
    const current = active();
    return current !== undefined && fieldIsSet(current, field);
  };

  const activeTitle = (): string => {
    const current = active();
    return current === undefined ? "Connection" : titleFor(current);
  };

  const requiredSatisfied = (): boolean =>
    cloudSelectionReady() &&
    visibleFields()
      .filter((field) => field.required)
      .every((field) => {
        const current = active();
        const draft = drafts()[field.key] ?? "";
        return draft !== "" || (current !== undefined && fieldIsSet(current, field));
      });

  const dirtyValues = (): ReadonlyArray<{ readonly key: string; readonly value: string }> => {
    const values: Array<{ readonly key: string; readonly value: string }> =
      visibleFields().flatMap((field) => {
        const current = active();
        const draft = drafts()[field.key] ?? "";
        if (current === undefined) {
          return draft === "" ? [] : [{ key: field.key, value: draft }];
        }
        if (field.kind === "secret") {
          return draft === "" ? [] : [{ key: field.key, value: draft }];
        }
        return draft === fieldValue(current, field) ? [] : [{ key: field.key, value: draft }];
      });
    const account = selectedCloudAccount();
    if (activeIntegration() === "twitch" && mode() === "cloud" && account !== undefined) {
      const current = active();
      const stored = current === undefined ? undefined : valueOf(current.values, "connection")?.value;
      const storedAccount = store
        .cloudAccounts()
        .find((candidate) => candidate.id === stored || candidate.login === stored);
      if (storedAccount?.id !== account.id) values.push({ key: "connection", value: account.id });
    }
    return values;
  };

  const dirty = (): boolean => {
    const current = active();
    if (current === undefined) return true;
    return (
      dirtyValues().length > 0 ||
      label().trim() !== current.label ||
      mode() !== current.mode
    );
  };

  const create = async (): Promise<void> => {
    if (label().trim() === "") {
      setError("Enter a connection label.");
      return;
    }
    if (!requiredSatisfied()) {
      setError("Fill the required fields first.");
      return;
    }
    const config: Record<string, string> = {};
    for (const field of visibleFields()) {
      const value = drafts()[field.key] ?? "";
      if (value !== "") config[field.key] = value;
    }
    const account = selectedCloudAccount();
    if (activeIntegration() === "twitch" && mode() === "cloud" && account !== undefined) {
      config["connection"] = account.id;
    }
    setError(undefined);
    const created = await store.createConnection({
      integration: integration(),
      label: label().trim(),
      config,
      ...(mode() === "auto" ? {} : { mode: mode() }),
    });
    if (created === undefined) {
      setError(store.lastActionError() ?? "Could not create the connection.");
      return;
    }
    setCreatedId(created.id);
    fillDrafts(created);
    props.onCreated?.(created);
    await connect(created);
  };

  const save = async (): Promise<boolean> => {
    const current = active();
    if (current === undefined) return false;
    const values = dirtyValues();
    if (values.length === 0 && label().trim() === current.label && mode() === current.mode) {
      return true;
    }
    const updated = await store.updateConnection({
      id: current.id,
      label: label().trim(),
      config: values.reduce<Record<string, string>>((all, value) => {
        all[value.key] = value.value;
        return all;
      }, {}),
      mode: mode(),
    });
    if (updated === undefined) {
      setError(store.lastActionError() ?? "Could not save the connection.");
      return false;
    }
    setError(undefined);
    fillDrafts(updated);
    return true;
  };

  const startAuth = async (connection: ConnectionSummary): Promise<void> => {
    const missing = connection.scopes.missing;
    const result = await store.startConnectionAuth(
      connection.id,
      mode(),
      missing.length > 0 ? missing : undefined,
    );
    if (result === undefined) {
      setError(store.lastActionError() ?? "Could not start the authorization.");
      return;
    }
    // The cloud answers with this placeholder when the machine is not paired;
    // lead with the sign-in instead of handing the person an instruction.
    if (result._tag === "none" && cloudAuthBlocked()) {
      await beginCloudSignIn(true);
      return;
    }
    setAuth(result);
  };

  const connect = async (
    connection: ConnectionSummary,
  ): Promise<ConnectionSummary | undefined> => {
    const next = await store.connectConnection(connection.id);
    if (next === undefined) return undefined;
    if (next.integration === "twitch" && mode() !== "cloud") await startAuth(next);
    return next;
  };

  const connectActive = async (): Promise<void> => {
    const current = active();
    if (current === undefined) return;
    if (!requiredSatisfied()) {
      setError("Fill the required fields first.");
      return;
    }
    const saved = await save();
    if (!saved) return;
    setError(undefined);
    await connect(current);
  };

  const disconnect = async (): Promise<void> => {
    const current = active();
    if (current === undefined) return;
    await store.disconnectConnection(current.id);
  };

  const reauthorize = async (): Promise<void> => {
    const current = active();
    if (current === undefined) return;
    const saved = await save();
    if (!saved) return;
    if (cloudAuthBlocked()) {
      await beginCloudSignIn(true);
      return;
    }
    await startAuth(current);
  };

  // Once the machine is paired, finish the authorization that was waiting on it.
  createEffect(() => {
    if (!cloudAuthPending() || !cloudSignedIn()) return;
    const current = active();
    setCloudAuthPending(false);
    setCloudLogin(undefined);
    if (current === undefined) return;
    void (async () => {
      await store.loadCloudAccounts();
      await startAuth(current);
    })();
  });

  const finishCloudAuth = async (): Promise<void> => {
    const current = active();
    if (current === undefined) {
      // Add connection: nothing to reconnect, just pick up the new account.
      setError(undefined);
      await store.loadCloudAccounts();
      setAuth(undefined);
      return;
    }
    setError(undefined);
    const next = await connect(current);
    if (next === undefined) {
      setError(store.lastActionError() ?? "Could not check the Twitch authorization.");
      return;
    }
    await store.loadCloudAccounts();
    if (next.requiresAuth) {
      setError("Twitch authorization is not complete yet. Finish in your browser, then check again.");
      return;
    }
    setAuth(undefined);
  };

  const approval = createMemo(() => {
    const current = active();
    if (current?.approval === undefined) return undefined;
    if (current.approval.kind === "accessibility" && !props.hasBridge) return undefined;
    if (current.approval.kind === "accessibility") {
      const status = props.permission ?? current.approval.status ?? "unknown";
      if (status === "granted") return undefined;
      return {
        ...current.approval,
        status,
      };
    }
    return current.approval;
  });

  const accessibilityBlocked = (): boolean =>
    approval()?.kind === "accessibility" && approval()?.status !== "granted";

  const runApproval = async (): Promise<void> => {
    const current = active();
    if (current === undefined || approval() === undefined) return;
    if (approval()?.kind === "accessibility") {
      if (accessibilityBlocked()) {
        props.onRequestAccessibility();
        return;
      }
    }
    await connect(current);
  };

  const statusLabel = (): string => {
    const current = active();
    if (current === undefined) return "";
    if (accessibilityBlocked()) return "Needs permission";
    if (current.approval?.kind === "vtuber-studio") return "Waiting for approval";
    return connectionStatusLabel(current.status);
  };

  const statusTone = (): ReturnType<typeof connectionStatusTone> => {
    const current = active();
    if (current === undefined) return "neutral";
    if (accessibilityBlocked()) return "warning";
    if (current.approval?.kind === "vtuber-studio") return "warning";
    return connectionStatusTone(current.status);
  };

  const isConnected = (): boolean => active()?.status === "connected";

  const boundTo = (): string =>
    (active()?.boundBy ?? [])
      .map((ref) => {
        const project = store.project(ref.projectId);
        return `${project?.name ?? ref.projectId} · ${ref.slot}`;
      })
      .join(", ");

  return (
    <Dialog
      title={isNew() ? "Add connection" : activeTitle()}
      description={
        isNew()
          ? "Choose an integration, then label and configure the instance."
          : undefined
      }
      onClose={props.onClose}
      footer={
        <Show
          when={!isNew()}
          fallback={
            <>
              <Button variant="ghost" onClick={props.onClose}>
                Cancel
              </Button>
              <Button
                variant="primary"
                data-testid="create-connection-submit"
                loading={saving()}
                disabled={label().trim() === ""}
                onClick={() => void create()}
              >
                Add connection
              </Button>
            </>
          }
        >
          <Show when={props.onDelete !== undefined}>
            <Button
              variant="ghost"
              class="mr-auto text-danger hover:text-danger"
              data-testid="delete-connection"
              onClick={() => props.onDelete?.()}
            >
              Delete
            </Button>
          </Show>
          <Show when={approval() === undefined}>
            <Show when={isConnected()}>
              <Button
                size="normal"
                variant="ghost"
                loading={store.isPending(`connection:${active()?.id}:disconnect`)}
                onClick={() => void disconnect()}
              >
                Disconnect
              </Button>
            </Show>
            <Show when={active()?.integration === "twitch"}>
              <Button
                size="normal"
                variant="outline"
                data-testid="connection-auth"
                loading={
                  store.isPending(`connection:${active()?.id}:auth`) ||
                  store.isPending("cloud:begin")
                }
                disabled={cloudSignInCode() !== undefined}
                onClick={() => void reauthorize()}
              >
                {cloudSignInCode() !== undefined
                  ? "Waiting for sign-in…"
                  : cloudAuthBlocked()
                    ? "Sign in to Ballast cloud"
                    : (active()?.scopes.missing.length ?? 0) > 0
                      ? "Re-authorize"
                      : "Sign in"}
              </Button>
            </Show>
            <Show when={dirty() && isConnected()}>
              <Button
                size="normal"
                variant="outline"
                loading={store.isPending(`connection:${active()?.id}:update`)}
                onClick={() => void save()}
              >
                Save
              </Button>
            </Show>
            <Show
              when={isConnected()}
              fallback={
                <Button
                  size="normal"
                  variant="primary"
                  data-testid="connection-connect"
                  disabled={!requiredSatisfied()}
                  loading={store.isPending(`connection:${active()?.id}:connect`)}
                  onClick={() => void connectActive()}
                >
                  Connect
                </Button>
              }
            >
              <Button size="normal" variant="neutral" onClick={props.onClose}>
                Done
              </Button>
            </Show>
          </Show>
          <Show when={approval() !== undefined}>
            <Button size="normal" variant="neutral" onClick={props.onClose}>
              Done
            </Button>
          </Show>
        </Show>
      }
    >
      <div class="max-h-[56vh] space-y-3 overflow-y-auto pr-0.5">
        <Show when={!isNew()}>
          <div class="flex items-center gap-2 text-[12px] text-muted">
            <Status tone={statusTone()}>{statusLabel()}</Status>
            <Show when={active()?.requiresAuth}>
              <span class="text-warning">authorization required</span>
            </Show>
          </div>
          <Show when={(active()?.boundBy.length ?? 0) > 0}>
            <p class="text-[11px] text-faint">
              In use by {boundTo()}; unbind it from those projects before deleting.
            </p>
          </Show>
        </Show>

        <Show when={isNew()}>
          <Field
            label="Integration"
            hint={definition()?.description}
          >
            <SelectInput
              data-testid="connection-integration"
              value={integration()}
              disabled={store.integrations().length === 0}
              onChange={(event) => setIntegration(event.currentTarget.value)}
            >
              <Show when={store.integrations().length === 0}>
                <option value="">Loading integrations…</option>
              </Show>
              <For each={store.integrations()}>
                {(entry) => (
                  <option value={entry.integration} selected={entry.integration === integration()}>
                    {entry.title}
                  </option>
                )}
              </For>
            </SelectInput>
          </Field>
        </Show>

        <Field label="Label">
          <TextInput
            data-testid="connection-label"
            value={label()}
            placeholder={definition()?.title ?? "Studio OBS"}
            onInput={(event) => setLabel(event.currentTarget.value)}
          />
        </Field>

        <Show when={allowedModes().length > 1}>
          <Field label="Mode">
            <SelectInput
              data-testid="connection-mode"
              value={mode()}
              onChange={(event) => setMode(parseMode(event.currentTarget.value))}
            >
              <For each={allowedModes()}>
                {(option) => (
                  <option value={option} selected={option === mode()}>
                    {modeLabels[option]}
                  </option>
                )}
              </For>
            </SelectInput>
          </Field>
        </Show>

        <Show when={activeIntegration() === "twitch" && mode() === "cloud"}>
          <Field label="Cloud account">
            <Show
              when={cloudSignedIn()}
              fallback={
                <div class="rounded-md border border-edge bg-layer-2 px-2.5 py-2">
                  <Show
                    when={cloudSignInCode()}
                    fallback={
                      <>
                        <p class="text-[11px] text-muted">
                          Cloud accounts belong to this machine's Ballast sign-in. Sign in
                          first, then choose an account.
                        </p>
                        <div class="mt-2 flex items-end gap-2">
                          <Field label="Machine name" class="w-40">
                            <TextInput
                              data-testid="connection-cloud-machine-name"
                              value={machineName()}
                              placeholder="Studio PC"
                              onInput={(event) => setMachineName(event.currentTarget.value)}
                            />
                          </Field>
                          <Button
                            size="small"
                            variant="primary"
                            data-testid="connection-cloud-sign-in"
                            loading={store.isPending("cloud:begin")}
                            disabled={machineName().trim() === ""}
                            onClick={() => void beginCloudSignIn(false)}
                          >
                            Sign in
                          </Button>
                        </div>
                        <Show when={store.cloud()?.state === "error" && store.cloud()?.error}>
                          <p class="mt-2 text-[11px] text-danger">{store.cloud()?.error}</p>
                        </Show>
                      </>
                    }
                  >
                    {(login) => (
                      <div>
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
                          Sign in with Anomaly and approve this machine. The accounts appear
                          here when it finishes.
                        </p>
                      </div>
                    )}
                  </Show>
                </div>
              }
            >
              <div class="space-y-1.5">
                <Show
                  when={store.cloudAccounts().length > 0}
                  fallback={
                    <p class="text-[11px] text-faint">
                      No Twitch accounts are linked to this cloud.
                    </p>
                  }
                >
                  <div class="space-y-1">
                    <For each={store.cloudAccounts()}>
                      {(account) => (
                        <label
                          data-testid="cloud-account"
                          data-account-id={account.id}
                          class="flex cursor-default items-start gap-2 rounded-md border border-edge bg-canvas px-2 py-1.5"
                        >
                          <input
                            type="radio"
                            name="cloud-account"
                            class="mt-0.5 size-3.5 shrink-0 accent-[var(--v2-text-text-accent)]"
                            aria-label={`${account.displayName} (@${account.login})`}
                            checked={selectedCloudAccount()?.id === account.id}
                            onChange={() =>
                              setDrafts((current) => ({
                                ...current,
                                connection: account.id,
                              }))
                            }
                          />
                          <Show
                            when={account.avatarUrl}
                            fallback={
                              <span class="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-layer-2 text-[9px] text-muted">
                                {account.displayName.trim().charAt(0).toUpperCase() || "?"}
                              </span>
                            }
                          >
                            {(url) => (
                              <img
                                src={url()}
                                alt=""
                                class="mt-0.5 size-5 shrink-0 rounded-full object-cover"
                              />
                            )}
                          </Show>
                          <span class="min-w-0 flex-1">
                            <span class="block truncate text-[12px] text-body">
                              {account.displayName}{" "}
                              <span class="text-[10px] text-faint">@{account.login}</span>
                            </span>
                            <span
                              class="block truncate text-[10px] text-faint"
                              title={account.scopes.join(", ")}
                            >
                              {account.scopes.length === 1
                                ? "1 scope"
                                : `${account.scopes.length} scopes`}
                              {account.scopes.length === 0
                                ? ""
                                : ` · ${account.scopes.join(", ")}`}
                            </span>
                            <Show when={account.needsReauth}>
                              <span class="block text-[10px] text-warning">
                                Reconnect this account
                              </span>
                            </Show>
                          </span>
                        </label>
                      )}
                    </For>
                  </div>
                </Show>
                <button
                  type="button"
                  disabled={store.isPending(`connection:${active()?.id}:auth`)}
                  onClick={() => void linkAnotherAccount()}
                  class="inline-flex items-center gap-1 text-[11px] text-accent hover:underline disabled:opacity-50"
                >
                  Link another account <ExternalLinkIcon size={11} />
                </button>
              </div>
            </Show>
          </Field>
        </Show>

        <Show when={activeIntegration() === "twitch" && mode() !== "cloud"}>
          <Show
            when={definition()?.redirectUrl}
            fallback={
              <div class="rounded-md border border-edge bg-layer-2 px-2.5 py-2 text-[11px] text-muted">
                No redirect URL was provided by the service. Own-app sign-in needs a fixed
                callback port; set{" "}
                <span class="font-mono text-body">BALLAST_TWITCH_CALLBACK_PORT</span> and restart
                the service.
              </div>
            }
          >
            {(url) => (
              <div class="rounded-md border border-edge bg-layer-2 px-2.5 py-2">
                <div class="flex items-center gap-2">
                  <div class="min-w-0 flex-1">
                    <p class="text-[10px] text-faint">Redirect URL</p>
                    <p class="break-all font-mono text-[11px] text-body">{url()}</p>
                  </div>
                  <IconButton
                    label="Copy redirect URL"
                    testId="connection-redirect-copy"
                    onClick={() => {
                      void navigator.clipboard.writeText(url()).catch(() => undefined);
                    }}
                  >
                    <CopyIcon size={12} />
                  </IconButton>
                </div>
              </div>
            )}
          </Show>
        </Show>

        <For each={visibleFields()}>
          {(field) => (
            <Field
              label={field.required ? `${field.label} *` : field.label}
              hint={
                field.kind === "secret" && isFieldStored(field)
                  ? "stored · leave blank to keep"
                  : field.description
              }
            >
              <Show
                when={field.kind === "select" && field.options !== undefined}
                fallback={
                  <TextInput
                    data-testid={`connection-field-${field.key}`}
                    type={field.kind === "secret" ? "password" : "text"}
                    value={drafts()[field.key] ?? ""}
                    placeholder={
                      field.kind === "secret" && isFieldStored(field)
                        ? "••••••••"
                        : (field.placeholder ?? "")
                    }
                    autocomplete="off"
                    onInput={(event) => {
                      const value = event.currentTarget.value;
                      setDrafts((current) => ({ ...current, [field.key]: value }));
                    }}
                  />
                }
              >
                <SelectInput
                  data-testid={`connection-field-${field.key}`}
                  value={drafts()[field.key] ?? ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDrafts((current) => ({ ...current, [field.key]: value }));
                  }}
                >
                  <option value="">Default</option>
                  <For each={field.options ?? []}>
                    {(option) => (
                      <option value={option} selected={option === drafts()[field.key]}>
                        {option}
                      </option>
                    )}
                  </For>
                </SelectInput>
              </Show>
            </Field>
          )}
        </For>

        <Show when={approval()}>
          {(current) => (
            <div class="rounded-md border border-edge bg-layer-2 px-2.5 py-2">
              <p class="text-[12px] text-body">
                {current().message ??
                  (current().kind === "accessibility"
                    ? "macOS requires Accessibility permission for the process running the Ballast service."
                    : 'Allow "Ballast" in VTube Studio (the plugin request is waiting for you).')}
              </p>
              <Show when={current().kind === "accessibility"}>
                <p class="mt-0.5 text-[11px] text-muted">
                  Accessibility permission: {current().status ?? "unknown"}
                </p>
              </Show>
              <Button
                size="small"
                variant="primary"
                class="mt-2"
                data-testid="connection-approval-action"
                loading={props.requestingPermission || store.isPending(`connection:${active()?.id}:connect`)}
                onClick={() => void runApproval()}
              >
                {current().kind === "accessibility" && accessibilityBlocked()
                  ? "Open System Settings"
                  : "Check again"}
              </Button>
            </div>
          )}
        </Show>

        <Show
          when={
            active()?.lastError &&
            approval() === undefined &&
            cloudSignInCode() === undefined
          }
        >
          <p class="rounded bg-[var(--v2-state-bg-danger)] px-2 py-1.5 text-[11px] text-danger">
            {active()?.lastError}
          </p>
        </Show>

        <Show when={auth()}>
          {(result) => (
            <div class="space-y-1.5 rounded-md border border-edge bg-canvas px-2.5 py-2 text-[12px]">
              <Show when={asBrowser(result())}>
                {(browser) => (
                  <>
                    <div class="flex items-center justify-between gap-3">
                      <span class="text-muted">
                        {activeIntegration() === "twitch" && mode() === "cloud"
                          ? "Finish in your browser, then check again."
                          : "Finish in your browser."}
                      </span>
                      <a
                        href={browser().url}
                        target="_blank"
                        rel="noreferrer"
                        class="inline-flex items-center gap-1 text-accent hover:underline"
                      >
                        Open page <ExternalLinkIcon size={11} />
                      </a>
                    </div>
                    <Show when={activeIntegration() === "twitch" && mode() === "cloud"}>
                      <div class="flex items-center justify-between gap-3">
                        <span class="text-[11px] text-faint">
                          {active() === undefined
                            ? "Reload the account list once you are done in the browser."
                            : "Re-authorizing this account reuses this machine's pairing."}
                        </span>
                        <Button
                          size="small"
                          variant="outline"
                          data-testid="connection-auth-check"
                          loading={
                            store.isPending("cloud:accounts") ||
                            store.isPending(`connection:${active()?.id}:connect`)
                          }
                          onClick={() => void finishCloudAuth()}
                        >
                          Check again
                        </Button>
                      </div>
                    </Show>
                  </>
                )}
              </Show>
              <Show when={asDevice(result())}>
                {(device) => (
                  <div class="flex items-center justify-between gap-3">
                    <span class="font-mono text-[14px] tracking-wider text-strong">
                      {device().userCode}
                    </span>
                    <a
                      href={device().verificationUrl}
                      target="_blank"
                      rel="noreferrer"
                      class="text-accent hover:underline"
                    >
                      Open page
                    </a>
                  </div>
                )}
              </Show>
              <Show when={asNone(result())}>
                {(none) => <p class="text-muted">{none().message}</p>}
              </Show>
            </div>
          )}
        </Show>

        <Show when={error()}>
          <p class="text-[11px] text-danger">{error()}</p>
        </Show>
      </div>
    </Dialog>
  );
};
