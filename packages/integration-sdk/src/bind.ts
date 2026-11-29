import * as Effect from "effect/Effect";
import type { DriverHost, ServiceDriverHost } from "./driver.ts";

/**
 * Bind the service-level host to one connection. `isCurrent` guards patches
 * and events from a stale instance: after a driver is restarted, the old
 * instance's updates are dropped instead of racing the new one.
 */
export const bindHost = (
  host: ServiceDriverHost,
  record: {
    readonly integration: string;
    readonly slot: string;
    readonly connectionId: string;
  },
  isCurrent: () => boolean = () => true,
): DriverHost => ({
  dataDir: host.dataDir,
  env: host.env,
  patch: (patch) => (isCurrent() ? host.patch(record.connectionId, patch) : Effect.void),
  publish: (topic, payload, options) => {
    if (!isCurrent()) return;
    host.publish({
      integration: record.integration,
      connectionId: record.connectionId,
      slot: options?.slot ?? record.slot,
      topic,
      payload,
      ...(options?.key === undefined ? {} : { key: options.key }),
    });
  },
  log: host.log,
  accountSlots: host.accountSlots,
  permissions: host.permissions,
  cloud: host.cloud,
  openUrl: host.openUrl,
  serviceScope: host.serviceScope,
  reconcile: host.reconcile,
});
