import type { MessagePort } from "node:worker_threads";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";
import type { ApiManifest, ApiProcedureManifest } from "./manifest.ts";
import { ScriptHost } from "./script.ts";
import { Runtime, type RuntimeService } from "./runtime.ts";
import { serveArtifactRpc } from "./artifact-rpc.ts";
import { captureSource, type DeclarationSource } from "./source.ts";

const isRpcWithProps = (value: Rpc.Any): value is Rpc.AnyWithProps =>
  (Predicate.isObject(value) || typeof value === "function") &&
  "payloadSchema" in value &&
  "successSchema" in value &&
  "errorSchema" in value &&
  "defectSchema" in value &&
  "annotations" in value;

const jsonSchema = (schema: Schema.Top): unknown =>
  Schema.toJsonSchemaDocument(schema);

export const toApiProcedureManifest = (rpc: Rpc.AnyWithProps): ApiProcedureManifest => {
  const stream = RpcSchema.isStreamSchema(rpc.successSchema);
  const success = stream ? rpc.successSchema.success : rpc.successSchema;
  const error = stream ? rpc.successSchema.error : rpc.errorSchema;
  return {
    name: rpc._tag,
    stream,
    payloadSchema: jsonSchema(rpc.payloadSchema),
    successSchema: jsonSchema(success),
    errorSchema: jsonSchema(error),
  };
};

export const toApiManifest = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
  source: DeclarationSource | undefined,
): ApiManifest => ({
  ...(source === undefined ? {} : { source }),
  procedures: [...group.requests.values()].flatMap((rpc) =>
    isRpcWithProps(rpc) ? [toApiProcedureManifest(rpc)] : [],
  ),
});

export class ApiDeclarationError extends Error {
  constructor() {
    super(
      "Ballast.Api.serve may be called once per project. Merge procedures into one RpcGroup instead of serving a second group.",
    );
    this.name = "ApiDeclarationError";
  }
}

export type ApiStart = (
  port: MessagePort,
  runtime: RuntimeService,
) => Effect.Effect<never, never, import("effect/Scope").Scope>;

/**
 * Serve the project API. Called in init: plan records the procedure schemas,
 * runtime registers handlers for the artifact host. Handlers run with
 * Ballast.Runtime and the rest of the script's captured services.
 */
export const serve = <
  Rpcs extends Rpc.Any,
  Handlers extends RpcGroup.HandlersFrom<Rpcs>,
>(
  group: RpcGroup.RpcGroup<Rpcs>,
  handlers: Handlers,
): Effect.Effect<
  void,
  ApiDeclarationError,
  | ScriptHost
  | Exclude<
      RpcGroup.HandlersServices<Rpcs, Handlers>,
      Runtime | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner
    >
  | Rpc.ServicesServer<Rpcs>
> => {
  const source = captureSource(2);
  return Effect.gen(function* () {
    const host = yield* ScriptHost;
    if (host.phase === "plan") {
      yield* host.declareApi(toApiManifest(group, source));
      return;
    }
    const context = yield* Effect.context<any>();
    yield* host.registerApi((port, runtime) =>
      serveArtifactRpc(port, group, handlers, context, runtime),
    );
  });
};
