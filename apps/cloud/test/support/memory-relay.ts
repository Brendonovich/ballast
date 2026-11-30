import { Effect } from "effect";
import type { WebSocket } from "ws";

import {
  encodeRelayServerMessage,
  type RelayServerMessage,
  type RelayStreamRef,
} from "@ballast/cloud-protocol";

import type { RelayGatewayService } from "../../src/relay/gateway.ts";
import {
  appendEvent,
  appendWebhook,
  emptyRelayLog,
  replayLog,
  type RelayLog,
} from "../../src/relay/state.ts";

/**
 * In-memory stand-in for the per-stream Durable Objects: it uses the same
 * append/replay state and broadcasts to every socket of a stream, so a test
 * can drive the app's gateway and real WebSocket upgrades without workerd.
 */
export class MemoryRelayStreams {
  private readonly logs = new Map<string, RelayLog>();
  private readonly sockets = new Map<string, Set<WebSocket>>();

  readonly gateway: RelayGatewayService = {
    enqueueEvent: (streamId, envelope) =>
      Effect.sync(() => {
        const next = appendEvent(this.log(streamId), envelope, Date.now());
        this.logs.set(streamId, next.log);
        if (next.result.duplicate || next.result.seq === null) return;
        this.broadcast(streamId, {
          _tag: "event",
          seq: next.result.seq,
          envelope,
          stale: false,
        });
      }),
    enqueueWebhook: (streamId, delivery, policy) =>
      Effect.sync(() => {
        const next = appendWebhook(this.log(streamId), delivery, policy, Date.now());
        this.logs.set(streamId, next.log);
        if (next.result.seq === null) return;
        this.broadcast(streamId, {
          _tag: "webhook_delivery",
          seq: next.result.seq,
          stale: false,
          delivery,
        });
      }),
    notify: (streamId, message) =>
      Effect.sync(() => {
        this.broadcast(streamId, message);
      }),
  };

  connect(
    streamId: string,
    stream: RelayStreamRef,
    socket: WebSocket,
    after: number | null,
  ): void {
    const replay = replayLog(this.log(streamId), stream, after, Date.now());
    this.logs.set(streamId, replay.log);
    socket.send(encodeRelayServerMessage(replay.hello));
    for (const message of replay.messages)
      socket.send(encodeRelayServerMessage(message));
    const peers = this.sockets.get(streamId) ?? new Set<WebSocket>();
    peers.add(socket);
    this.sockets.set(streamId, peers);
    socket.on("close", () => peers.delete(socket));
  }

  head(streamId: string): number {
    return this.log(streamId).nextSeq - 1;
  }

  private log(streamId: string): RelayLog {
    return this.logs.get(streamId) ?? emptyRelayLog;
  }

  private broadcast(streamId: string, message: RelayServerMessage): void {
    const encoded = encodeRelayServerMessage(message);
    for (const socket of this.sockets.get(streamId) ?? [])
      if (socket.readyState === socket.OPEN) socket.send(encoded);
  }
}
