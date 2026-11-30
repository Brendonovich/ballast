import { For, Show, createEffect, createSignal } from "solid-js";
import type { JSX } from "solid-js";
import type { ShareServerSummary } from "@ballast/agent-protocol";

import { useAgent } from "../../state/context.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { openExternal } from "../../lib/open-external.ts";
import { Button, Field, Status, TextInput, cx } from "../../ui/primitives.tsx";
import { toast } from "../../ui/toast.tsx";

const who = (server: ShareServerSummary): string | undefined => {
  const user = server.user;
  if (user === undefined) return undefined;
  return user.username === null ? (user.name ?? user.id) : "@" + user.username;
};

/**
 * Start a browser sign-in to a share server. The Ballast cloud uses the
 * machine's cloud sign-in; another server runs its own Anomaly sign-in.
 */
export const useShareSignIn = () => {
  const store = useAgent();
  return async (server?: string): Promise<void> => {
    const started = await store.beginShareSignIn(server);
    if (started === undefined) {
      toast.error("Could not start sign-in", store.lastActionError() ?? "The share server is unreachable.");
      return;
    }
    openExternal(started.verificationUriComplete ?? started.verificationUri);
  };
};

/**
 * Settings → Sharing (decisions 0014, 0018): the default share server and this
 * machine's sign-in to each server a project uses. The cloud reuses the
 * machine's cloud sign-in; other share servers get their own.
 */
export const SharingDetails = (props: {
  /** Runs the one cloud sign-in from this dialog, which owns the code panel. */
  readonly onCloudSignIn?: () => void;
}): JSX.Element => {
  const store = useAgent();
  const signIn = useShareSignIn();
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");

  createEffect(() => {
    const result = store.shareSignInResult();
    if (result !== undefined && !result.ok) toast.error("Sign-in failed", result.error ?? result.server);
  });

  const servers = () => store.shareServers()?.servers ?? [];
  const defaultServer = () => store.shareServers()?.defaultServer;
  const defaultIsCloud = (): boolean => {
    const url = defaultServer();
    return url !== undefined && store.shareServers()?.servers.some(
      (server) => server.url === url && server.viaCloud === true,
    ) === true;
  };

  const saveDefault = async (value?: string): Promise<void> => {
    if (await store.setDefaultShareServer(value)) setEditing(false);
    else toast.error("Could not set the share server", store.lastActionError() ?? "");
  };

  return (
    <div>
      <div class="flex min-h-9 items-center justify-between gap-6 border-b border-edge py-1.5 text-[12px]">
        <span class="text-muted">Default server</span>
        <Show
          when={editing()}
          fallback={
            <span class="flex min-w-0 items-center gap-2 text-body">
              <span
                data-testid="share-default-server"
                class={cx("truncate", defaultIsCloud() || defaultServer() === undefined ? "" : "font-mono")}
              >
                {defaultServer() === undefined
                  ? "Not configured"
                  : defaultIsCloud()
                    ? "Ballast cloud"
                    : defaultServer()}
              </span>
              <button
                type="button"
                class="text-accent hover:underline"
                onClick={() => {
                  setDraft(defaultServer() ?? "");
                  setEditing(true);
                }}
              >
                Change
              </button>
            </span>
          }
        >
          <span class="flex items-end gap-2">
            <Field label="Server URL" class="w-64">
              <TextInput
                data-testid="share-default-server-input"
                value={draft()}
                autofocus
                placeholder="https://share.example"
                onInput={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveDefault(draft());
                }}
              />
            </Field>
            <Button variant="primary" loading={store.isPending("shares:default")} onClick={() => void saveDefault(draft())}>
              Save
            </Button>
            <Button variant="ghost" title="Use the built-in server again" onClick={() => void saveDefault()}>
              Reset
            </Button>
          </span>
        </Show>
      </div>
      <Show
        when={servers().length > 0}
        fallback={
          <p class="py-3 text-[11px] text-faint">No share servers yet.</p>
        }
      >
        <For each={servers()}>
          {(server) => (
            <div
              data-testid="share-server"
              class="flex min-h-11 items-center justify-between gap-6 border-b border-edge py-2 text-[12px] last:border-b-0"
            >
              <div class="min-w-0">
                <p class="truncate text-body">
                  <Show when={server.viaCloud} fallback={<span class="font-mono">{server.url}</span>}>
                    Ballast cloud
                  </Show>
                </p>
                <p class="text-[11px] text-faint">
                  {server.default ? "Default · " : ""}
                  {server.projects === 1 ? "1 project" : `${server.projects} projects`}
                  <Show when={server.viaCloud}>
                    {who(server) === undefined
                      ? " · needs your cloud sign-in"
                      : " · uses your cloud sign-in"}
                  </Show>
                  <Show when={server.signedInAt}>{(at) => <> · signed in {formatDateTime(at())}</>}</Show>
                </p>
              </div>
              <Show
                when={who(server)}
                fallback={
                  <Show
                    when={server.viaCloud}
                    fallback={
                      <Button
                        variant="primary"
                        size="small"
                        data-testid="share-sign-in"
                        loading={store.isPending("shares:sign-in")}
                        onClick={() => void signIn(server.url)}
                      >
                        Sign in with Anomaly
                      </Button>
                    }
                  >
                    {/* One sign-in (0018): the cloud card owns the code. */}
                    <Show
                      when={props.onCloudSignIn}
                      fallback={<span class="text-[11px] text-faint">Sign in again under Cloud</span>}
                    >
                      <Button
                        variant="primary"
                        size="small"
                        data-testid="share-cloud-sign-in"
                        onClick={() => props.onCloudSignIn?.()}
                      >
                        Sign in again
                      </Button>
                    </Show>
                  </Show>
                }
              >
                {(name) => (
                  <span class="flex items-center gap-3">
                    <Status tone="success">{name()}</Status>
                    <Show when={!server.viaCloud}>
                      <Button
                        variant="ghost"
                        size="small"
                        data-testid="share-sign-out"
                        loading={store.isPending(`shares:sign-out:${server.url}`)}
                        onClick={() => void store.signOutShareServer(server.url)}
                      >
                        Sign out
                      </Button>
                    </Show>
                  </span>
                )}
              </Show>
            </div>
          )}
        </For>
      </Show>
    </div>
  );
};
