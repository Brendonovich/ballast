export const ballastResourceAnnotation = "ballast.resource";
export const ballastSubscriptionAnnotation = "ballast.subscription";
export const stdoutPaneKey = "stdout";
export const resourcePaneKey = (id: string): string => `resource:${id}`;
export const subscriptionPaneKey = (id: string): string => `subscription:${id}`;

export type ResourceStatus =
  | "pending"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";
export type SubscriptionStatus = "pending" | "active" | "failed";

export interface ResourceDeclarationInfo {
  readonly id: string;
  readonly kind: string;
}

export interface SubscriptionInfo {
  readonly id: string;
  readonly display?: string;
  readonly type?: string;
}

/** Optional synchronous observer used by UIs (such as the interactive TUI) to follow a run. */
export interface RunObserver {
  readonly resourcesDeclared?: (resources: ReadonlyArray<ResourceDeclarationInfo>) => void;
  readonly subscriptionsDeclared?: (subscriptions: ReadonlyArray<SubscriptionInfo>) => void;
  readonly resourceChanged?: (id: string, status: ResourceStatus, error?: string) => void;
  readonly subscriptionChanged?: (
    id: string,
    status: SubscriptionStatus,
    error?: string,
  ) => void;
  readonly subscriptionEvent?: (id: string, event: unknown) => void;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
