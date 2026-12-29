export const ballastResourceAnnotation = "ballast.resource";
export const ballastSubscriptionAnnotation = "ballast.subscription";
export const stdoutPaneKey = "stdout";
export const artifactPaneKey = (name: string): string => `artifact:${name}`;
export const resourcePaneKey = (id: string): string => `resource:${id}`;
export const subscriptionPaneKey = (id: string): string => `subscription:${id}`;
export const webSocketPaneKey = (id: string): string => `websocket:${id}`;

export type ResourceStatus =
  | "pending"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";
export type SubscriptionStatus = "pending" | "active" | "failed";
export type WebSocketStatus = "connecting" | "connected" | "disconnected" | "failed";

export interface ResourceDeclarationInfo {
  readonly id: string;
  readonly kind: string;
}

export interface SubscriptionInfo {
  readonly id: string;
  readonly display?: string;
  readonly type?: string;
}

export interface ArtifactDeclarationInfo {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly url?: string;
  readonly transparent?: boolean;
}

export interface WebSocketInfo {
  readonly id: string;
  readonly url: string;
  readonly protocols?: ReadonlyArray<string>;
}

export interface SocketMessageInfo {
  readonly connectionId?: string;
  readonly direction: "inbound" | "outbound";
  readonly kind: "text" | "binary";
  readonly bytes: number;
  readonly preview?: string;
}

export interface ServerClientInfo {
  readonly id: string;
  readonly remote?: string;
  readonly path?: string;
}

export interface ArtifactRequestInfo {
  readonly artifact?: string;
  readonly channel: string;
  readonly procedure: string;
  readonly payload?: unknown;
}

/** Optional synchronous observer used by UIs (such as the interactive TUI) to follow a run. */
export interface RunObserver {
  readonly artifactsDeclared?: (artifacts: ReadonlyArray<ArtifactDeclarationInfo>) => void;
  readonly artifactRequest?: (request: ArtifactRequestInfo) => void;
  readonly resourcesDeclared?: (resources: ReadonlyArray<ResourceDeclarationInfo>) => void;
  readonly subscriptionsDeclared?: (subscriptions: ReadonlyArray<SubscriptionInfo>) => void;
  readonly resourceChanged?: (id: string, status: ResourceStatus, error?: string) => void;
  readonly subscriptionChanged?: (
    id: string,
    status: SubscriptionStatus,
    error?: string,
  ) => void;
  readonly subscriptionEvent?: (id: string, event: unknown) => void;
  readonly webSocketsDeclared?: (webSockets: ReadonlyArray<WebSocketInfo>) => void;
  readonly webSocketChanged?: (
    id: string,
    status: WebSocketStatus,
    detail?: string,
  ) => void;
  readonly webSocketMessage?: (id: string, message: SocketMessageInfo) => void;
  readonly serverListening?: (id: string, address: string) => void;
  readonly serverClientConnected?: (id: string, client: ServerClientInfo) => void;
  readonly serverClientDisconnected?: (id: string, clientId: string) => void;
  readonly serverMessage?: (id: string, message: SocketMessageInfo) => void;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
