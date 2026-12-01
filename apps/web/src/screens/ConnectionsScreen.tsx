import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "solid-js";
import type { ConnectionSummary, PermissionStatus } from "@ballast/agent-protocol";

import { useAgent } from "../state/context.tsx";
import { useAccessibilityPermission } from "../permissions.ts";
import { clearConnectionFocus, flash, pendingConnectionFocus } from "../lib/project-intent.ts";
import { ConnectionDialog } from "./connections/ConnectionDialog.tsx";
import {
  connectionStatusLabel,
  connectionStatusTone,
  integrationName,
} from "../lib/format.ts";
import { ChevronDownIcon } from "../ui/icons.tsx";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  StatusDot,
  cx,
} from "../ui/primitives.tsx";

interface ApprovalView {
  readonly kind: "vtuber-studio" | "accessibility";
  readonly message: string;
  readonly status?: PermissionStatus;
}

const approvalFor = (
  connection: ConnectionSummary,
  hasBridge: boolean,
  permission: PermissionStatus | undefined,
): ApprovalView | undefined => {
  const approval = connection.approval;
  if (approval === undefined) {
    if (
      connection.integration === "keyboard" &&
      hasBridge &&
      permission !== undefined &&
      permission !== "granted"
    ) {
      return {
        kind: "accessibility",
        message:
          "macOS requires Accessibility permission for the process running the Ballast service.",
        status: permission,
      };
    }
    return undefined;
  }
  if (approval.kind === "accessibility") {
    if (!hasBridge) return undefined;
    const status = permission ?? approval.status ?? "unknown";
    if (status === "granted") return undefined;
    return {
      kind: "accessibility",
      message:
        approval.message ??
        "macOS requires Accessibility permission for the process running the Ballast service.",
      status,
    };
  }
  return {
    kind: "vtuber-studio",
    message:
      approval.message ??
      'Allow "Ballast" in VTube Studio (the plugin request is waiting for you).',
  };
};

const accountLabel = (connection: ConnectionSummary): string | undefined =>
  connection.account === undefined ? undefined : `@${connection.account.login}`;

const detailOf = (connection: ConnectionSummary, approval: ApprovalView | undefined): string => {
  if (approval?.kind === "accessibility") return "Needs Accessibility permission";
  if (approval !== undefined) return approval.message;
  if (connection.integration === "keyboard") return connection.lastError ?? "";
  return connection.lastError ?? connection.detail ?? "";
};

/** One instance: status, name, account and drill-in. Clicking opens its dialog. */
const ConnectionRow = (props: {
  readonly connection: ConnectionSummary;
  readonly hasBridge: boolean;
  readonly permission: PermissionStatus | undefined;
  readonly onOpen: () => void;
}): JSX.Element => {
  const approval = (): ApprovalView | undefined =>
    approvalFor(props.connection, props.hasBridge, props.permission);
  const statusLabel = (): string => {
    if (approval()?.kind === "accessibility") return "Needs permission";
    if (approval()?.kind === "vtuber-studio") return "Waiting for approval";
    return connectionStatusLabel(props.connection.status);
  };
  const statusTone = (): ReturnType<typeof connectionStatusTone> => {
    if (approval()?.kind === "accessibility") return "warning";
    if (approval()?.kind === "vtuber-studio") return "warning";
    return connectionStatusTone(props.connection.status);
  };
  const statusClass = (): string => {
    const tone = statusTone();
    if (tone === "danger") return "text-danger";
    if (tone === "warning") return "text-warning";
    return "text-muted";
  };

  return (
    <button
      type="button"
      data-testid="connection-row"
      data-connection-id={props.connection.id}
      data-approval={approval()?.kind}
      title={detailOf(props.connection, approval()) || undefined}
      class="flex min-h-12 w-full items-center gap-3 border-b border-edge px-3 text-left transition-colors last:border-b-0 hover:bg-hover"
      onClick={props.onOpen}
    >
      <StatusDot tone={statusTone()} pulse={props.connection.status === "connecting"} />
      <span class="min-w-0 flex-1 truncate text-[13px] text-body">{props.connection.label}</span>
      <Show when={accountLabel(props.connection)}>
        {(account) => (
          <span class="shrink-0 truncate text-[11px] text-faint">{account()}</span>
        )}
      </Show>
      <span class={cx("shrink-0 text-[12px]", statusClass())}>{statusLabel()}</span>
      <ChevronDownIcon size={12} class="shrink-0 -rotate-90 text-faint" />
    </button>
  );
};

export const ConnectionsScreen = (): JSX.Element => {
  const store = useAgent();
  const permission = useAccessibilityPermission();
  const [adding, setAdding] = createSignal(false);
  const [editingId, setEditingId] = createSignal<string>();
  const [deletingId, setDeletingId] = createSignal<string>();

  // An issue in the top bar asked to show this instance.
  createEffect(() => {
    const id = pendingConnectionFocus();
    if (id === undefined || store.connection(id) === undefined) return;
    clearConnectionFocus();
    requestAnimationFrame(() =>
      flash(document.querySelector(`[data-testid="connection-row"][data-connection-id="${CSS.escape(id)}"]`)),
    );
  });

  const editing = createMemo(() => {
    const id = editingId();
    return id === undefined ? undefined : store.connection(id);
  });
  const deleting = createMemo(() => {
    const id = deletingId();
    return id === undefined ? undefined : store.connection(id);
  });

  const groups = createMemo(() => {
    const map = new Map<string, ConnectionSummary[]>();
    for (const connection of store.connections()) {
      const list = map.get(connection.integration) ?? [];
      list.push(connection);
      map.set(connection.integration, list);
    }
    return [...map.entries()]
      .map(([integration, connections]) => ({
        integration,
        title: connections[0]?.title ?? integrationName(integration),
        connections: connections.slice().sort((left, right) => left.label.localeCompare(right.label)),
      }))
      .sort((left, right) => left.title.localeCompare(right.title));
  });

  const remove = async (): Promise<void> => {
    const connection = deleting();
    if (connection === undefined) return;
    const deleted = await store.deleteConnection(connection.id);
    if (deleted) setDeletingId(undefined);
  };

  const open = (connection: ConnectionSummary): void => {
    setEditingId(connection.id);
  };

  return (
    <div>
      <PageHeader
        title="Connections"
        actions={
          <Button
            variant="primary"
            data-testid="add-connection"
            onClick={() => setAdding(true)}
          >
            Add connection
          </Button>
        }
      />

      <Show
        when={groups().length > 0}
        fallback={
          <EmptyState
            title="No connections yet"
            description="Add an integration instance, then bind it to a project slot."
            action={
              <Button variant="neutral" onClick={() => setAdding(true)}>
                Add connection
              </Button>
            }
          />
        }
      >
        <div class="mt-6 space-y-4">
          <For each={groups()}>
            {(group) => (
              <section data-testid="connection-group" data-integration={group.integration}>
                <div class="px-1 pb-2.5">
                  <h2 class="text-[12px] font-medium text-body">{group.title}</h2>
                </div>
                <div class="overflow-hidden rounded-lg border border-edge-strong bg-layer">
                  <For each={group.connections}>
                    {(connection) => (
                      <ConnectionRow
                        connection={connection}
                        hasBridge={permission.hasBridge}
                        permission={permission.status()}
                        onOpen={() => open(connection)}
                      />
                    )}
                  </For>
                </div>
              </section>
            )}
          </For>
        </div>
      </Show>

      <Show when={adding()}>
        <ConnectionDialog
          connection={undefined}
          permission={permission.status()}
          requestingPermission={permission.requesting()}
          hasBridge={permission.hasBridge}
          onRequestAccessibility={() => void permission.request()}
          onClose={() => setAdding(false)}
        />
      </Show>

      <Show when={editing()}>
        {(connection) => (
          <ConnectionDialog
            connection={connection()}
            permission={permission.status()}
            requestingPermission={permission.requesting()}
            hasBridge={permission.hasBridge}
            onRequestAccessibility={() => void permission.request()}
            onClose={() => setEditingId(undefined)}
            onDelete={
              connection().boundBy.length === 0
                ? () => {
                    setEditingId(undefined);
                    setDeletingId(connection().id);
                  }
                : undefined
            }
          />
        )}
      </Show>

      <Show when={deleting()}>
        {(connection) => (
          <ConfirmDialog
            title={`Delete ${connection().label}?`}
            description="The instance and its stored settings are removed. This does not touch any project files."
            confirmLabel="Delete"
            pending={store.isPending(`connection:${connection().id}:delete`)}
            onCancel={() => setDeletingId(undefined)}
            onConfirm={() => void remove()}
          />
        )}
      </Show>
    </div>
  );
};
