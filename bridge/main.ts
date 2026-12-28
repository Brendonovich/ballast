import net from "node:net";
import { pathToFileURL } from "node:url";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Formatter,
  Layer,
  Logger,
  PubSub,
  Queue,
  Ref,
  References,
  Stream,
} from "effect";
import {
  Runtime,
  ScriptHost,
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  makeRuntime,
  runtimeKey,
  type ScriptHandler,
  type SubscriptionOptions,
  type SubscriptionProducer,
} from "@ballast/core";

interface SubscriptionRuntime<Event> {
  readonly pubsub: PubSub.PubSub<Event>;
  readonly history: Ref.Ref<readonly Event[]>;
}

type Mode = "plan" | "run";

const [portArg, scriptArg, modeArg] = process.argv.slice(2);
if (portArg === undefined || scriptArg === undefined || modeArg === undefined) {
  process.stderr.write("usage: bridge <port> <script> <plan|run>\n");
  process.exit(2);
}
const mode: Mode = modeArg === "run" ? "run" : "plan";
const port = Number(portArg);

let socket: net.Socket | undefined;
let connected: Promise<net.Socket> | undefined;

const connect = (): Promise<net.Socket> => {
  if (connected !== undefined) return connected;
  connected = new Promise((resolve, reject) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setEncoding("utf8");
    s.once("connect", () => {
      socket = s;
      resolve(s);
    });
    s.once("error", reject);
    s.on("close", () => {
      process.exit(0);
    });
  });
  return connected;
};

let outbox: string[] = [];
const send = (message: unknown): void => {
  const line = JSON.stringify(message) + "\n";
  if (socket !== undefined) {
    socket.write(line);
  } else {
    outbox.push(line);
    void connect().then((s) => {
      for (const item of outbox) s.write(item);
      outbox = [];
    });
  }
};

interface PendingRpc {
  readonly deferred: Deferred.Deferred<unknown, Error>;
}
const pendingRpc = new Map<number, PendingRpc>();
let rpcCounter = 0;
const eventListeners = new Map<string, Set<(data: unknown) => void>>();

const makeProxySocket = (resource: string) => {
  const call = (requestType: string, requestData?: unknown): Effect.Effect<any, any> => {
    const id = ++rpcCounter;
    const deferred = Deferred.makeUnsafe<unknown, Error>();
    pendingRpc.set(id, { deferred });
    send({ type: "rpc", id, method: "call", resource, requestType, requestData: requestData ?? null });
    return Deferred.await(deferred);
  };
  const events = (eventType: string) =>
    Stream.callback<unknown>((queue) =>
      Effect.gen(function* () {
        const key = resource + ":" + eventType;
        let listeners = eventListeners.get(key);
        if (listeners === undefined) {
          listeners = new Set();
          eventListeners.set(key, listeners);
        }
        const listener = (data: unknown) => {
          Queue.offerUnsafe(queue as unknown as Queue.Queue<unknown, never>, data);
        };
        listeners.add(listener);
        send({ type: "subscribe", resource, event: eventType });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            const current = eventListeners.get(key);
            if (current !== undefined) {
              current.delete(listener);
              if (current.size === 0) eventListeners.delete(key);
            }
          }),
        );
      }),
    );
  return { call, events };
};

const logger = Logger.make<unknown, void>((options) => {
  const annotations = options.fiber.getRef(References.CurrentLogAnnotations) as Record<string, unknown>;
  const resource = annotations[ballastResourceAnnotation];
  const subscription = annotations[ballastSubscriptionAnnotation];
  const level = String(options.logLevel).toUpperCase();
  const messages = Array.isArray(options.message) ? options.message : [options.message];
  const parts = messages.map((message) =>
    typeof message === "string" ? message : Formatter.format(message, { space: 2 }),
  );
  let text = parts.join(" ");
  let cause: string | undefined;
  if (options.cause.reasons.length > 0) {
    cause = Cause.pretty(options.cause);
    text = text.length > 0 ? text + "\n" + cause : cause;
  }
  send({
    type: "log",
    level,
    message: text,
    resource: typeof resource === "string" ? resource : null,
    subscription: typeof subscription === "string" ? subscription : null,
  });
});

interface SubscriptionRecord {
  readonly key: { key: string };
  readonly producer: SubscriptionProducer<any>;
  readonly options: SubscriptionOptions;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
}

const main = async (): Promise<void> => {
  await connect();
  const url = pathToFileURL(scriptArg).href;
  const module = (await import(url)) as { default?: unknown };
  if (!Effect.isEffect(module.default)) {
    throw new Error(`Script "${scriptArg}" must default-export Ballast.script(...)`);
  }
  const script = module.default as Effect.Effect<any, any, ScriptHost>;

  const declarations: Array<{ kind: string; id: string }> = [];
  const requirements: Array<{ resource: string; requirement: unknown }> = [];
  const handlers: ScriptHandler[] = [];
  const subscriptions: SubscriptionRecord[] = [];
  const layers: Array<{ key: { key: string }; layer: Layer.Layer<any, any, any> }> = [];

  const declareResource = (declaration: { kind: string; id: string }) => {
    const existing = declarations.find((item) => item.id === declaration.id);
    if (existing !== undefined) {
      if (existing.kind !== declaration.kind) {
        throw new Error(
          `Resource id "${declaration.id}" is already used by a "${existing.kind}" resource`,
        );
      }
      return;
    }
    declarations.push(declaration);
    send({ type: "declare", id: declaration.id, kind: declaration.kind });
  };

  const host = Layer.succeed(ScriptHost, {
    declare: (declaration: { kind: string; id: string }) =>
      Effect.sync(() => declareResource(declaration)),
    addRequirement: (resourceId: string, requirement: unknown) =>
      Effect.sync(() => {
        requirements.push({ resource: resourceId, requirement });
        send({ type: "requirement", resource: resourceId, requirement });
      }),
    registerRun: (handler: ScriptHandler) =>
      Effect.sync(() => {
        handlers.push(handler);
      }),
    registerSubscription: <Event>(
      producer: SubscriptionProducer<Event>,
      options: SubscriptionOptions,
      attributes?: Readonly<Record<string, string>>,
    ) =>
      Effect.sync(() => {
        const key = runtimeKey<SubscriptionRuntime<Event>>(
          `subscription:${options.id}:${subscriptions.length}`,
        );
        subscriptions.push({ key, producer, options, attributes });
        send({
          type: "subscription",
          id: options.id,
          display: options.display ?? null,
          eventType: attributes?.["ballast.event.type"] ?? null,
          attributes: attributes ?? {},
        });
        return key;
      }),
    registerLayer: (layer: Layer.Layer<any, any, any>) =>
      Effect.sync(() => {
        const key = runtimeKey<Context.Context<any>>(`layer:${layers.length}`);
        layers.push({ key, layer });
        return key;
      }),
  });

  // Wait for runtime start signal when in run mode.
  const startPromise = new Promise<void>((resolve) => {
    resolveStart = resolve;
  });

  // Socket message dispatch.
  let incoming = "";
  const s = socket!;
  s.on("data", (chunk: string) => {
    incoming += chunk;
    while (true) {
      const nl = incoming.indexOf("\n");
      if (nl < 0) break;
      const line = incoming.slice(0, nl);
      incoming = incoming.slice(nl + 1);
      if (line.length === 0) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      handleIncoming(message);
    }
  });

  const handleIncoming = (message: any): void => {
    if (message.type === "rpcResult") {
      const pending = pendingRpc.get(message.id);
      if (pending === undefined) return;
      pendingRpc.delete(message.id);
      if (message.ok === true) {
        Deferred.doneUnsafe(pending.deferred, Effect.succeed(message.value));
      } else {
        const error = new Error(String(message.error ?? "RPC failed"));
        Deferred.doneUnsafe(pending.deferred, Effect.fail(error));
      }
      return;
    }
    if (message.type === "event") {
      const listeners = eventListeners.get(message.resource + ":" + message.event);
      if (listeners !== undefined) {
        for (const listener of listeners) listener(message.data);
      }
      return;
    }
    if (message.type === "start") {
      if (resolveStart !== undefined) resolveStart();
      return;
    }
    if (message.type === "stop") {
      process.exit(0);
    }
  };

  try {
    await Effect.runPromise(
      Effect.provide(script, host).pipe(Effect.provide(Logger.layer([logger]))),
    );
  } catch (error) {
    send({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  send({ type: "ready" });
  if (mode === "plan") return;

  await startPromise;
  if (socket === undefined) return;

  const capabilities = new Map<string, unknown>();
  for (const declaration of declarations) {
    if (declaration.kind === "obs.connection") {
      capabilities.set(declaration.id, makeProxySocket(declaration.id));
    }
  }
  const runtime = makeRuntime(capabilities);

  const runtimeProgram = Effect.gen(function* () {
    for (const subscription of subscriptions) {
      const pubsub = yield* PubSub.unbounded<unknown>();
      const history = yield* Ref.make<readonly unknown[]>([]);
      capabilities.set(subscription.key.key, { pubsub, history });
    }
    for (const registered of layers) {
      const context = yield* Layer.build(registered.layer).pipe(
        Effect.provideService(Runtime, runtime),
      );
      capabilities.set(registered.key.key, context);
    }
    const subscriptionRunners: Array<Effect.Effect<void, any, any>> = [];
    for (const subscription of subscriptions) {
      const state = capabilities.get(subscription.key.key) as {
        pubsub: PubSub.PubSub<unknown>;
        history: Ref.Ref<readonly unknown[]>;
      };
      const subscriptionId = subscription.options.id;
      const publish = (event: unknown): Effect.Effect<void> =>
        Ref.update(state.history, (items) => [...items, event]).pipe(
          Effect.andThen(
            Effect.sync(() => {
              send({ type: "subscriptionEvent", id: subscriptionId, event });
            }),
          ),
          Effect.andThen(PubSub.publish(state.pubsub, event)),
          Effect.asVoid,
        );
      subscriptionRunners.push(
        Effect.gen(function* () {
          send({ type: "subscriptionChanged", id: subscriptionId, status: "active" });
          yield* subscription.producer(publish);
        }).pipe(
          Effect.annotateLogs({ [ballastSubscriptionAnnotation]: subscriptionId }),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                send({
                  type: "subscriptionChanged",
                  id: subscriptionId,
                  status: "failed",
                  error: Cause.pretty(exit.cause),
                });
              }
            }),
          ),
        ),
      );
    }
    const all: Array<Effect.Effect<void, any, never>> = [];
    for (const handler of handlers) {
      all.push(Effect.provideService(handler(), Runtime, runtime) as any);
    }
    for (const runner of subscriptionRunners) {
      all.push(Effect.provideService(runner, Runtime, runtime) as any);
    }
    yield* Effect.all(all, { concurrency: "unbounded" }) as any;
  }).pipe(Effect.provide(Logger.layer([logger])));

  try {
    await Effect.runPromise(runtimeProgram as any);
    send({ type: "done" });
  } catch (error) {
    send({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};

let resolveStart: (() => void) | undefined;

main().catch((error) => {
  send({ type: "error", message: error instanceof Error ? error.message : String(error) });
});
