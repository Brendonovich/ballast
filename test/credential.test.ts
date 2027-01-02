import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { NodePath } from "@effect/platform-node";
import { Effect, Ref, Schema } from "effect";

import {
  collectCredentialFieldReferences,
  planScript,
  preflightScript,
  resolveConfigCredentialFields,
  runScript,
  type CredentialAuthorizationInfo,
  type CredentialDefinition,
  type ResourceDefinition,
} from "@ballast/core";
import { credentialProbeKind } from "./credential.fixture.ts";

const fixture = resolve(import.meta.dirname, "./credential.fixture.ts");

interface ProbeConfig {
  readonly credential?: string | undefined;
  readonly accessToken: string;
  readonly label?: string | undefined;
}

interface RecordedCredentialCall {
  readonly id: string;
  readonly oauth: string;
  readonly resourceIds: ReadonlyArray<string>;
  readonly requirements: ReadonlyArray<string>;
  readonly label: string | undefined;
}

const makeProbeCredentials = () => {
  const calls: Array<RecordedCredentialCall> = [];
  const definition: CredentialDefinition<{ readonly label?: string | undefined }> = {
    domain: "example.com",
    config: Schema.Struct({ label: Schema.optional(Schema.String) }),
    connect: (config, context) =>
      Effect.gen(function* () {
        calls.push({
          id: context.id,
          oauth: context.oauth,
          resourceIds: context.resources.map((resource) => resource.id),
          requirements: context.resources.flatMap((resource) =>
            resource.requirements.map(
              (requirement) =>
                (requirement as { readonly scope?: string }).scope ?? String(requirement),
            ),
          ),
          label: config.label,
        });
        const fields = {
          accessToken: "token:" + context.oauth + ":" + (config.label ?? "default"),
          label: config.label ?? "default",
          scopes: context.resources.flatMap((resource) =>
            resource.requirements.map((requirement) => String(requirement)),
          ),
        };
        const state = yield* Ref.make(fields);
        return {
          fields: Ref.get(state),
          refresh: Ref.get(state),
        };
      }),
  };
  return { definition, calls };
};

const makeProbeResource = (
  seen: Array<ProbeConfig>,
  validated: Array<ProbeConfig> = [],
) => {
  const resource: ResourceDefinition<ProbeConfig, { readonly config: ProbeConfig }> = {
    kind: credentialProbeKind,
    config: Schema.Struct({
      credential: Schema.optional(Schema.String),
      accessToken: Schema.String,
      label: Schema.optional(Schema.String),
    }),
    credentialRefs: (raw) => {
      if (typeof raw !== "object" || raw === null) return [];
      const credential = (raw as { readonly credential?: unknown }).credential;
      return typeof credential === "string" ? [credential] : [];
    },
    validate: (config) =>
      Effect.sync(() => {
        validated.push(config);
      }),
    connect: (config) =>
      Effect.sync(() => {
        seen.push(config);
        return { config };
      }),
  };
  return resource;
};

test("credential providers authorize once per user-named credential and resources reference fields", async () => {
  const labelName = "BALLAST_TEST_CREDENTIAL_LABEL";
  const previousLabel = process.env[labelName];
  process.env[labelName] = "env-label";
  const { definition, calls } = makeProbeCredentials();
  const seen: Array<ProbeConfig> = [];
  const confirmations: Array<CredentialAuthorizationInfo> = [];
  const resource = makeProbeResource(seen);
  try {
    await Effect.runPromise(
      runScript(
        fixture,
        [resource],
        {
          credentials: {
            main: { oauth: "example.com", label: `{env:${labelName}}` },
            second: { oauth: "https://example.com/second/" },
          },
          resources: {
            primary: {
              credential: "main",
              accessToken: "{credential:main.accessToken}",
              label: "{credential:main.label}",
            },
            primarySub: {
              credential: "main",
              accessToken: "{credential:main.accessToken}",
            },
            secondary: {
              credential: "second",
              accessToken: "{credential:second.accessToken}",
            },
          },
        },
        {
          credentials: [definition],
          confirmCredentialAuthorization: (info) =>
            Effect.sync(() => {
              confirmations.push(info);
            }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );

    assert.deepEqual(confirmations, [
      { id: "main", oauth: "example.com", resourceIds: ["primary", "primarySub"] },
      { id: "second", oauth: "example.com/second", resourceIds: ["secondary"] },
    ]);
    assert.equal(calls.length, 2, JSON.stringify(calls));
    const primary = calls.find((call) => call.id === "main");
    assert.ok(primary);
    assert.equal(primary.oauth, "example.com");
    assert.deepEqual(primary.resourceIds, ["primary", "primarySub"]);
    assert.deepEqual(primary.requirements, ["primary", "primarySub"]);
    assert.equal(primary.label, "env-label");
    const secondary = calls.find((call) => call.id === "second");
    assert.ok(secondary);
    assert.equal(secondary.oauth, "example.com/second");
    assert.deepEqual(secondary.resourceIds, ["secondary"]);
    assert.deepEqual(secondary.requirements, ["secondary"]);
    assert.equal(secondary.label, undefined);

    assert.deepEqual(seen, [
      {
        credential: "main",
        accessToken: "token:example.com:env-label",
        label: "env-label",
      },
      {
        credential: "main",
        accessToken: "token:example.com:env-label",
      },
      {
        credential: "second",
        accessToken: "token:example.com/second:default",
      },
    ]);
  } finally {
    if (previousLabel === undefined) delete process.env[labelName];
    else process.env[labelName] = previousLabel;
  }
});

test("preflight authorizes referenced credentials and resolves credential fields without connecting resources", async () => {
  const { definition, calls } = makeProbeCredentials();
  const seen: Array<ProbeConfig> = [];
  const validated: Array<ProbeConfig> = [];
  const resource = makeProbeResource(seen, validated);
  const report = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        credentials: {
          main: { oauth: "example.com" },
          second: { oauth: "example.com/second" },
          unused: { oauth: "example.com" },
        },
        resources: {
          primary: {
            credential: "main",
            accessToken: "{credential:main.accessToken}",
          },
          primarySub: {
            credential: "main",
            accessToken: "{credential:main.accessToken}",
          },
          secondary: {
            credential: "second",
            accessToken: "{credential:second.accessToken}",
          },
        },
      },
      { credentials: [definition] },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.deepEqual(report.credentials, [
    { id: "main", oauth: "example.com", ok: true },
    { id: "second", oauth: "example.com/second", ok: true },
    { id: "unused", oauth: "example.com", ok: true },
  ]);
  assert.deepEqual(report.resources, [
    { id: "primary", kind: credentialProbeKind, ok: true },
    { id: "primarySub", kind: credentialProbeKind, ok: true },
    { id: "secondary", kind: credentialProbeKind, ok: true },
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => call.id),
    ["main", "second"],
  );
  assert.equal(seen.length, 0);
  assert.deepEqual(validated, [
    { credential: "main", accessToken: "token:example.com:default" },
    { credential: "main", accessToken: "token:example.com:default" },
    { credential: "second", accessToken: "token:example.com/second:default" },
  ]);

  const invalidCredential = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        credentials: { main: { oauth: "example.com", label: 123 } },
        resources: {
          primary: { credential: "main", accessToken: "x" },
          primarySub: { credential: "main", accessToken: "x" },
          secondary: { credential: "main", accessToken: "x" },
        },
      },
      { credentials: [definition] },
    ).pipe(Effect.provide(NodePath.layer)),
  ).catch((error: unknown) => error);
  assert.match(
    invalidCredential instanceof Error ? invalidCredential.message : String(invalidCredential),
    /Invalid credential "main"/,
  );
});

test("preflight reports credential failures separately and marks dependent resources failed", async () => {
  const failing: CredentialDefinition = {
    domain: "example.com",
    config: Schema.Struct({}),
    connect: () => Effect.fail(new Error("authorization cancelled")),
  };
  const seen: Array<ProbeConfig> = [];
  const resource = makeProbeResource(seen);
  const report = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        credentials: { main: { oauth: "example.com" } },
        resources: {
          primary: { credential: "main", accessToken: "{credential:main.accessToken}" },
          primarySub: { credential: "main", accessToken: "{credential:main.accessToken}" },
          secondary: { credential: "main", accessToken: "{credential:main.accessToken}" },
        },
      },
      { credentials: [failing] },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.deepEqual(report.credentials, [
    {
      id: "main",
      oauth: "example.com",
      ok: false,
      error: 'Credential "main" authorization failed: authorization cancelled',
    },
  ]);
  assert.ok(report.resources.every((result) => !result.ok));
  assert.match(report.resources[0]?.error ?? "", /Credential "main" authorization failed/);
  assert.equal(seen.length, 0);
});

test("credential config schema and errors cover sources, undeclared ids and missing fields", async () => {
  const { definition } = makeProbeCredentials();
  const seen: Array<ProbeConfig> = [];
  const resource = makeProbeResource(seen);
  const manifest = await Effect.runPromise(
    planScript(fixture, [resource], { credentials: [definition] }).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  const properties = manifest.configSchema.properties as Record<string, any>;
  assert.ok(properties.credentials);
  const entry = properties.credentials.additionalProperties.oneOf[0] as {
    properties: { oauth: { pattern: string } };
    required: Array<string>;
  };
  assert.equal(
    entry.properties.oauth.pattern,
    "^(https?://)?(www\\.)?example\\.com(/.*)?$",
  );
  assert.ok(entry.required.includes("oauth"));

  await assert.rejects(
    () =>
      Effect.runPromise(
        preflightScript(
          fixture,
          [resource],
          {
            credentials: { bad: { oauth: "unknown.test" } },
            resources: {
              primary: { credential: "bad", accessToken: "x" },
              primarySub: { credential: "bad", accessToken: "x" },
              secondary: { credential: "bad", accessToken: "x" },
            },
          },
          { credentials: [definition] },
        ).pipe(Effect.provide(NodePath.layer)),
      ),
    /No credential provider is registered for oauth "unknown\.test" \(credential "bad"\)/,
  );

  const undeclaredReport = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        resources: {
          primary: { credential: "missing", accessToken: "x" },
          primarySub: { credential: "missing", accessToken: "x" },
          secondary: { credential: "missing", accessToken: "x" },
        },
      },
      { credentials: [definition] },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.ok(undeclaredReport.resources.every((result) => !result.ok));
  assert.match(
    undeclaredReport.resources[0]?.error ?? "",
    /Credential "missing" is not declared in the credentials config section/,
  );

  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(
          fixture,
          [resource],
          {
            credentials: {
              main: { oauth: "example.com" },
              second: { oauth: "example.com/second" },
            },
            resources: {
              primary: {
                credential: "main",
                accessToken: "{credential:main.missing}",
              },
              primarySub: {
                credential: "main",
                accessToken: "{credential:main.accessToken}",
              },
              secondary: {
                credential: "second",
                accessToken: "{credential:second.accessToken}",
              },
            },
          },
          { credentials: [definition] },
        ).pipe(Effect.provide(NodePath.layer)),
      ),
    /Credential "main" has no value for field "missing"/,
  );
});

test("credential field references only accept the credential: prefix", async () => {
  const refs = await Effect.runPromise(
    collectCredentialFieldReferences({ accessToken: "{oauth:main.accessToken}" }),
  );
  assert.deepEqual(refs, []);
  const resolved = await Effect.runPromise(
    resolveConfigCredentialFields(
      {
        accessToken: "{credential:main.accessToken}",
        legacy: "{oauth:main.accessToken}",
      },
      new Map([["main", { accessToken: "token" }]]),
    ),
  );
  assert.deepEqual(resolved, {
    accessToken: "token",
    legacy: "{oauth:main.accessToken}",
  });
});
test("offline preflight validates credentials through the provider preflight hook without connect", async () => {
  const validated: Array<ProbeConfig> = [];
  const resource = makeProbeResource([], validated);
  const definition: CredentialDefinition = {
    domain: "example.com",
    config: Schema.Struct({}),
    preflight: (_config, context) =>
      Effect.succeed({
        fields: Effect.succeed({
          accessToken: "offline:" + context.oauth,
        }),
        refresh: Effect.fail(new Error("offline preflight cannot refresh")),
      }),
    connect: () => Effect.die(new Error("offline preflight must not connect credentials")),
  };
  const report = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        credentials: { main: { oauth: "example.com" } },
        resources: {
          primary: { credential: "main", accessToken: "{credential:main.accessToken}" },
          primarySub: { credential: "main", accessToken: "{credential:main.accessToken}" },
          secondary: { credential: "main", accessToken: "{credential:main.accessToken}" },
        },
      },
      { mode: "check", credentials: [definition] },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.deepEqual(report.credentials, [
    { id: "main", oauth: "example.com", ok: true },
  ]);
  assert.ok(report.resources.every((result) => result.ok));
  assert.deepEqual(validated, [
    { credential: "main", accessToken: "offline:example.com" },
    { credential: "main", accessToken: "offline:example.com" },
    { credential: "main", accessToken: "offline:example.com" },
  ]);

  const unsupported = await Effect.runPromise(
    preflightScript(
      fixture,
      [resource],
      {
        credentials: { main: { oauth: "example.com" } },
        resources: {
          primary: { credential: "main", accessToken: "{credential:main.accessToken}" },
          primarySub: { credential: "main", accessToken: "{credential:main.accessToken}" },
          secondary: { credential: "main", accessToken: "{credential:main.accessToken}" },
        },
      },
      {
        mode: "check",
        credentials: [
          {
            domain: "example.com",
            config: Schema.Struct({}),
            connect: () => Effect.die(new Error("must not connect")),
          },
        ],
      },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(unsupported.credentials[0]?.ok, false);
  assert.match(unsupported.credentials[0]?.error ?? "", /does not support offline preflight/);
  assert.ok(unsupported.resources.every((result) => !result.ok));
});

