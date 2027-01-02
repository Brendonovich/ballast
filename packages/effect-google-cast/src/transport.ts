import { NodeSocket } from "@effect/platform-node";
import { Duration, Effect } from "effect";
import type { Scope } from "effect/Scope";
import { Socket } from "effect/socket";
import { CastUnreachable } from "./errors.ts";

export interface CastTransport {
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, CastUnreachable>;
  readonly read: () => Effect.Effect<Uint8Array, CastUnreachable>;
}

export interface CastTransportOptions {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
}

export type CastTransportFactory = (
  options: CastTransportOptions,
) => Effect.Effect<CastTransport, CastUnreachable, Scope>;

const describeCause = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown; readonly reason?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) return record.message;
    if (typeof record.reason === "object" && record.reason !== null) {
      const reason = record.reason as { readonly message?: unknown; readonly description?: unknown };
      if (typeof reason.message === "string" && reason.message.length > 0) return reason.message;
      if (typeof reason.description === "string" && reason.description.length > 0) {
        return reason.description;
      }
    }
  }
  return String(error);
};

const joinChunks = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (chunks.length === 1) return chunks[0] ?? new Uint8Array();
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
};

/** TLS transport for the Cast v2 protocol on port 8009. */
export const makeNodeTransport = (
  options: CastTransportOptions,
): Effect.Effect<CastTransport, CastUnreachable, Scope> =>
  Effect.gen(function* () {
    const socket = yield* NodeSocket.makeTls({
      host: options.host,
      port: options.port,
      rejectUnauthorized: false,
      openTimeout: Duration.millis(options.timeoutMs),
    }).pipe(
      Effect.mapError(
        (error) =>
          new CastUnreachable({
            host: options.host,
            port: options.port,
            operation: "connect TLS",
            reason: describeCause(error),
          }),
      ),
    );
    const pull = yield* Socket.readerBytes(socket).pipe(
      Effect.mapError(
        (error) =>
          new CastUnreachable({
            host: options.host,
            port: options.port,
            operation: "open reader",
            reason: describeCause(error),
          }),
      ),
    );
    const writer = yield* socket.writer.pipe(
      Effect.mapError(
        (error) =>
          new CastUnreachable({
            host: options.host,
            port: options.port,
            operation: "open writer",
            reason: describeCause(error),
          }),
      ),
    );
    return {
      write: (bytes) =>
        writer.write(bytes).pipe(
          Effect.mapError(
            (error) =>
              new CastUnreachable({
                host: options.host,
                port: options.port,
                operation: "write",
                reason: describeCause(error),
              }),
          ),
        ),
      read: () =>
        pull.pipe(
          Effect.map(joinChunks),
          Effect.mapError(
            (error) =>
              new CastUnreachable({
                host: options.host,
                port: options.port,
                operation: "read",
                reason: describeCause(error),
              }),
          ),
        ),
    };
  });
