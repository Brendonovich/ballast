import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { plan } from "@ballast/planner";

const example = fileURLToPath(
  new URL("../../../../examples/keyboard-hotkey.ts", import.meta.url),
);
const callRequest = fileURLToPath(new URL("./fixtures/call-request.ts", import.meta.url));

describe("plan keyboard scripts", () => {
  it.effect("subscribes without a connection and records the hotkey condition", () =>
    Effect.gen(function* () {
      const manifest = yield* plan(example);

      expect(manifest.connections).toEqual([]);
      expect(
        manifest.topics.map((topic) => [topic.integration, topic.slot, topic.topic]),
      ).toEqual([
        ["keyboard", "local", "keyboard/Hotkey"],
        ["keyboard", "local", "keyboard/KeyDown"],
      ]);
      expect(manifest.topics.find((entry) => entry.topic === "keyboard/Hotkey")?.condition).toEqual({
        keys: "Ctrl+Shift+F1",
        state: "down",
      });
      expect(manifest.requests).toEqual([
        { integration: "keyboard", slot: "local", request: "keyboard/tap", scopes: [] },
        {
          integration: "keyboard",
          slot: "local",
          request: "keyboard/toggle",
          scopes: [],
        },
      ]);
    }),
  );

  it.effect("kills the plan client when init calls tap", () =>
    Effect.gen(function* () {
      const error = yield* plan(callRequest).pipe(Effect.flip);
      expect(error.message).toContain("RequestCalledDuringPlanError");
    }),
  );
});
