import { Duration, Effect, Option, Ref } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Schema from "effect/Schema";
import {
  KeyLightHttpError,
  KeyLightInvalidRequest,
  KeyLightInvalidResponse,
  KeyLightUnreachable,
  type KeyLightError,
} from "./errors.ts";

export interface KeyLightState {
  readonly on: boolean;
  /** Device brightness percentage, 0..100. */
  readonly brightness: number;
  /** Device color temperature in mireds, 143..344 (coolest to warmest). */
  readonly temperature: number;
}

export interface KeyLightTarget {
  readonly on?: boolean;
  readonly brightness?: number;
  readonly temperature?: number;
}

export interface KeyLightDriverConfig {
  readonly host: string;
  readonly fallbackHost?: string;
  readonly port: number;
  readonly timeoutMs: number;
}

export interface KeyLightDriver<R = never> {
  readonly get: () => Effect.Effect<KeyLightState, KeyLightError, R>;
  readonly set: (
    target: KeyLightTarget,
  ) => Effect.Effect<KeyLightState, KeyLightError, R>;
}

const MIN_TEMPERATURE = 143;
const MAX_TEMPERATURE = 344;
const MIN_BRIGHTNESS = 0;
const MAX_BRIGHTNESS = 100;

const WireLightSchema = Schema.Struct({
  on: Schema.Union([Schema.Boolean, Schema.Number]),
  brightness: Schema.Number,
  temperature: Schema.Number,
});

const LightsResponseSchema = Schema.Struct({
  lights: Schema.Array(WireLightSchema),
});

type WireLight = Schema.Schema.Type<typeof WireLightSchema>;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

const wireState = (state: KeyLightState): WireLight => ({
  on: state.on ? 1 : 0,
  brightness: state.brightness,
  temperature: state.temperature,
});

const stateFromWire = (light: WireLight): KeyLightState => ({
  on: typeof light.on === "boolean" ? light.on : light.on !== 0,
  brightness: light.brightness,
  temperature: light.temperature,
});

/** Collect raw error codes/messages from wrapped fetch/transport errors. */
const describeCause = (error: unknown): string => {
  const parts: Array<string> = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || value === null || value === undefined || seen.has(value)) return;
    if (typeof value === "string") {
      if (value.length > 0) parts.push(value);
      return;
    }
    if (typeof value !== "object") return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record.code === "string") parts.push(record.code);
    if (typeof record.message === "string") parts.push(record.message);
    if (typeof record.description === "string") parts.push(record.description);
    if (record.cause !== undefined) visit(record.cause, depth + 1);
    if (record.reason !== undefined) visit(record.reason, depth + 1);
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) visit(item, depth + 1);
    }
  };
  visit(error, 0);
  const unique = [...new Set(parts.filter((part) => part.trim().length > 0))];
  return unique.join(": ") || String(error);
};

const fallbackPattern =
  /ENOTFOUND|EAI_AGAIN|EAI_FAIL|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|timed out/i;

const shouldTryFallback = (error: KeyLightError): boolean =>
  error instanceof KeyLightUnreachable && fallbackPattern.test(error.reason);

const formatHost = (host: string): string => {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
};

const normalizeTarget = (
  target: KeyLightTarget,
): Effect.Effect<KeyLightTarget, KeyLightInvalidRequest> =>
  Effect.gen(function* () {
    const normalized: {
      on?: boolean;
      brightness?: number;
      temperature?: number;
    } = {};
    if (target.on !== undefined) {
      if (typeof target.on !== "boolean") {
        return yield* Effect.fail(
          new KeyLightInvalidRequest({
            field: "on",
            reason: "on must be a boolean",
          }),
        );
      }
      normalized.on = target.on;
    }
    if (target.brightness !== undefined) {
      if (typeof target.brightness !== "number" || !Number.isFinite(target.brightness)) {
        return yield* Effect.fail(
          new KeyLightInvalidRequest({
            field: "brightness",
            reason: "brightness must be a finite number",
          }),
        );
      }
      normalized.brightness = clamp(
        Math.round(target.brightness),
        MIN_BRIGHTNESS,
        MAX_BRIGHTNESS,
      );
    }
    if (target.temperature !== undefined) {
      if (typeof target.temperature !== "number" || !Number.isFinite(target.temperature)) {
        return yield* Effect.fail(
          new KeyLightInvalidRequest({
            field: "temperature",
            reason: "temperature must be a finite number of mireds",
          }),
        );
      }
      normalized.temperature = clamp(
        Math.round(target.temperature),
        MIN_TEMPERATURE,
        MAX_TEMPERATURE,
      );
    }
    return normalized;
  });

/** Plain Key Light HTTP driver in native device units (percent and mireds). */
export const makeKeyLightDriver = (
  config: KeyLightDriverConfig,
): Effect.Effect<KeyLightDriver, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const cached = yield* Ref.make<KeyLightState | undefined>(undefined);
    const urlFor = (host: string): string =>
      `http://${formatHost(host)}:${config.port}/elgato/lights`;

    const requestOnce = (
      host: string,
      method: "GET" | "PUT",
      operation: string,
      body?: KeyLightState,
    ): Effect.Effect<KeyLightState, KeyLightError> =>
      Effect.gen(function* () {
        const targetUrl = urlFor(host);
        let request = HttpClientRequest.make(method)(targetUrl);
        if (body !== undefined) {
          request = HttpClientRequest.bodyJsonUnsafe(request, {
            numberOfLights: 1,
            lights: [wireState(body)],
          });
          request = HttpClientRequest.setHeader(request, "content-type", "application/json");
        }
        const sent = yield* http.execute(request).pipe(
          Effect.mapError(
            (cause) =>
              new KeyLightUnreachable({
                host,
                port: config.port,
                operation,
                timeoutMs: config.timeoutMs,
                reason: describeCause(cause),
              }),
          ),
          Effect.timeoutOption(Duration.millis(config.timeoutMs)),
        );
        if (Option.isNone(sent)) {
          return yield* Effect.fail(
            new KeyLightUnreachable({
              host,
              port: config.port,
              operation,
              timeoutMs: config.timeoutMs,
              reason: `timed out after ${config.timeoutMs}ms`,
            }),
          );
        }
        const response = sent.value;
        if (response.status < 200 || response.status >= 300) {
          const text = yield* response.text.pipe(
            Effect.catch(() => Effect.succeed("")),
          );
          return yield* Effect.fail(
            new KeyLightHttpError({
              host,
              port: config.port,
              operation,
              status: response.status,
              body: text.slice(0, 500),
            }),
          );
        }
        const text = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new KeyLightInvalidResponse({
                host,
                port: config.port,
                operation,
                reason: `could not read response body: ${describeCause(cause)}`,
              }),
          ),
        );
        let parsed: unknown;
        try {
          parsed = text.trim().length === 0 ? undefined : JSON.parse(text);
        } catch (error) {
          return yield* Effect.fail(
            new KeyLightInvalidResponse({
              host,
              port: config.port,
              operation,
              reason: `response was not valid JSON: ${describeCause(error)}`,
            }),
          );
        }
        const decoded = Option.getOrUndefined(
          Schema.decodeUnknownOption(LightsResponseSchema)(parsed),
        );
        if (decoded === undefined) {
          return yield* Effect.fail(
            new KeyLightInvalidResponse({
              host,
              port: config.port,
              operation,
              reason: "response did not contain a lights array",
            }),
          );
        }
        const light = decoded.lights[0];
        if (light === undefined) {
          return yield* Effect.fail(
            new KeyLightInvalidResponse({
              host,
              port: config.port,
              operation,
              reason: "response contained no lights",
            }),
          );
        }
        return stateFromWire(light);
      });

    const request = (
      method: "GET" | "PUT",
      operation: string,
      body?: KeyLightState,
    ): Effect.Effect<KeyLightState, KeyLightError> =>
      requestOnce(config.host, method, operation, body).pipe(
        Effect.catch((error) => {
          if (
            config.fallbackHost !== undefined &&
            config.fallbackHost !== config.host &&
            shouldTryFallback(error)
          ) {
            return requestOnce(config.fallbackHost, method, operation, body);
          }
          return Effect.fail(error);
        }),
      );

    const get = (): Effect.Effect<KeyLightState, KeyLightError> =>
      request("GET", "GET /elgato/lights").pipe(
        Effect.tap((state) => Ref.set(cached, state)),
      );

    const set = (
      target: KeyLightTarget,
    ): Effect.Effect<KeyLightState, KeyLightError> =>
      Effect.gen(function* () {
        const normalizedTarget = yield* normalizeTarget(target);
        const current =
          (yield* Ref.get(cached)) ?? (yield* get());
        const next: KeyLightState = {
          on: normalizedTarget.on ?? current.on,
          brightness: normalizedTarget.brightness ?? current.brightness,
          temperature: normalizedTarget.temperature ?? current.temperature,
        };
        const applied = yield* request("PUT", "PUT /elgato/lights", next);
        yield* Ref.set(cached, applied);
        return applied;
      });

    return { get, set };
  });
