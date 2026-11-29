import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createAgentRuntime } from "../src/agent/client.ts";
import { readRealServiceInfo } from "./real-service.ts";

/** Running hides the status word, so the button is gone or shows only issues. */
const expectRunning = async (page: Page, options: { readonly timeout: number }): Promise<void> => {
  await expect(page.getByTestId("toggle-project")).toHaveText("Stop", options);
  await expect(
    page.locator('[data-testid="project-status"]:not([data-status="running"])'),
  ).toHaveCount(0, options);
};

const projectSlug = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");

const projectBundle = (title: string): string => `import * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import { Effect, Schema } from "effect";

export const title = "${title}";

const Cooldown = Schema.Struct({ reason: Schema.String });

export default Effect.gen(function* () {
  yield* Ballast.Artifact("dashboard", {
    title: "Stream dashboard",
    entry: "./artifacts/dashboard/main.ts",
  });
  const greeting = yield* Ballast.Param.string("greeting", {
    title: "Greeting",
    description: "Shown in both run logs.",
    default: "hello",
  });
  yield* Ballast.Param.strings("scenes", {
    title: "Scenes",
    description: "Scenes to cycle through.",
    default: ["Game", "BRB"],
  });
  yield* Harness.Connection("main");
  const cooldown = yield* Ballast.Timer.subscribe(
    "cooldown",
    Cooldown,
    (fire) => Effect.log(\`cooldown \${fire.payload.reason}\`),
    {
      title: "Cooldown",
      onStale: "deliver",
      maxAgeMs: 24 * 60 * 60_000,
    },
  );

  yield* Ballast.run("alpha", Effect.gen(function* () {
    yield* cooldown.after("demo", "10 minutes", { reason: "demo" });
    yield* Effect.log(\`\${yield* greeting} from alpha\`);
  }));

  yield* Ballast.run("beta", Effect.gen(function* () {
    yield* Effect.log(\`\${yield* greeting} from beta\`);
  }));
});
`;

const brokenBundle = (): string => `import * as Ballast from "@ballast/core";
import { Effect } from "effect";

const broken: number = "latest change failed";

export default Effect.gen(function* () {
  yield* Ballast.run("broken", Effect.log(\`broken \${broken}\`));
});
`;

const artifactEntry = `export default (root: HTMLElement) => {
  root.style.background = "#0b1020";
  root.style.color = "#e6edf7";
  root.style.minHeight = "100vh";
  root.style.padding = "32px";
  root.style.fontFamily = "ui-sans-serif, system-ui, sans-serif";
  const heading = document.createElement("h1");
  heading.textContent = "E2E artifact";
  const note = document.createElement("p");
  note.textContent = "Served by the real artifact gateway.";
  note.style.color = "#8fa3c4";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Bump counter";
  button.style.marginTop = "16px";
  const counter = document.createElement("output");
  counter.setAttribute("data-testid", "artifact-counter");
  counter.textContent = "0";
  counter.style.marginLeft = "12px";
  let count = 0;
  button.addEventListener("click", () => {
    count += 1;
    counter.textContent = String(count);
  });
  root.replaceChildren(heading, note, button, counter);
};
`;

const tickBundle = (title: string): string => `import * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import { Effect } from "effect";

export const title = "${title}";

export default Effect.gen(function* () {
  const harness = yield* Harness.Connection("main");
  // Harness ticks keep no history by default; chat messages do.
  yield* Harness.Tick.subscribe("tick", harness, (tick) => Effect.log(\`tick \${tick.n}\`));
  yield* Harness.Chat.subscribe("chat", harness, (message) => Effect.log(\`chat \${message.text}\`));
}) satisfies Ballast.Project;
`;

const writeBundle = async (
  projectsDir: string,
  projectName: string,
  content: string,
): Promise<string> => {
  const directory = join(projectsDir, projectSlug(projectName));
  await mkdir(join(directory, "artifacts", "dashboard"), { recursive: true });
  await writeFile(join(directory, "artifacts", "dashboard", "main.ts"), artifactEntry, "utf8");
  const file = join(directory, "ballast.ts");
  await writeFile(file, content, "utf8");
  return file;
};

const appReady = async (page: Page): Promise<void> => {
  await expect(page.locator("#boot")).toHaveCount(0);
  await expect(page.getByTestId("app-shell")).toBeVisible();
};

const goHome = async (page: Page): Promise<void> => {
  const switcher = page.getByTestId("project-switcher");
  if (await switcher.isVisible().catch(() => false)) {
    await switcher.click();
    await page.getByTestId("project-switcher-all").click();
  } else {
    await page.getByTestId("nav-projects").click();
  }
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
};

const goConnections = async (page: Page): Promise<void> => {
  const compact = page.getByTestId("project-mode-connections");
  if (await compact.isVisible().catch(() => false)) {
    await compact.click();
  } else {
    await page.getByTestId("nav-connections").click();
  }
  await expect(page.getByTestId("connection-row").first()).toBeVisible();
};

const createProject = async (page: Page, name: string): Promise<void> => {
  await goHome(page);
  await page.getByTestId("new-project").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByTestId("create-project-name").fill(name);
  await page.getByTestId("create-project-submit").click();
  await expect(page.getByRole("heading", { name })).toBeVisible({ timeout: 20_000 });
};

const openProject = async (page: Page, name: string): Promise<void> => {
  await goHome(page);
  const row = page.getByTestId("project-row").filter({ hasText: name });
  await expect(row).toBeVisible();
  await row.getByRole("button").first().click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
};

const unit = (page: Page, name: string) =>
  page.locator(`[data-testid="outline-row"][data-unit-name="${name}"]`);

/** The outline starts collapsed; its open state then persists per project. */
const openOutline = async (page: Page): Promise<void> => {
  const panel = page.getByTestId("outline-panel");
  await expect(panel).toBeVisible();
  if ((await panel.getAttribute("data-open")) !== "true") {
    await page.getByTestId("outline-toggle").click();
  }
  await expect(panel).toHaveAttribute("data-open", "true");
};

const harnessRequirement = (page: Page) =>
  page.locator(
    '[data-testid="project-requirement"][data-integration="harness"][data-slot="main"]',
  );

const fillHarnessForm = async (
  page: Page,
  label: string,
): Promise<void> => {
  await goConnections(page);
  await page.getByTestId("add-connection").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByTestId("connection-integration").selectOption("harness");
  await page.getByTestId("connection-label").fill(label);
};

const submitHarnessForm = async (page: Page, label: string): Promise<string> => {
  await page.getByTestId("create-connection-submit").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(label);
  await expect(dialog.getByText("Connected", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await dialog.getByRole("button", { name: "Done" }).click();
  const row = page.getByTestId("connection-row").filter({ hasText: label });
  await expect(row).toBeVisible();
  const id = await row.getAttribute("data-connection-id");
  if (id === null) throw new Error("Harness connection row has no id");
  return id;
};

test("real service: connection instances, project bindings, workers, artifacts, logs and failed changes", async ({
  page,
}) => {
  test.slow();
  const info = readRealServiceInfo();
  test.skip(info === undefined, "real service was not started by globalSetup");
  if (info === undefined) return;
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  let artifactRenewals = 0;
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/rpc")) return;
    socket.on("framesent", (frame) => {
      const payload =
        typeof frame.payload === "string"
          ? frame.payload
          : frame.payload.toString("utf8");
      if (payload.includes("RenewArtifactView")) artifactRenewals += 1;
    });
  });

  // The service starts with no projects; skip first-run onboarding.
    await page.addInitScript(() => localStorage.setItem("ballast.onboardingDismissed", "1"));
    await page.goto(`${info.url}/?token=${encodeURIComponent(info.token)}`);
    await page.evaluate(() => localStorage.setItem("ballast.theme", "dark"));
    await page.reload();
    await appReady(page);
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();

    // ListIntegrations drives the catalog; the fixed callback port supplies Twitch's redirect URL.
    await goConnections(page);
    await page.getByTestId("add-connection").click();
    const catalogDialog = page.getByRole("dialog");
    await expect(catalogDialog.getByTestId("connection-integration")).toContainText("Harness");
    await catalogDialog.getByTestId("connection-integration").selectOption("twitch");
    await expect(catalogDialog).toContainText("http://localhost:43123/callback");
    await catalogDialog.getByRole("button", { name: "Close" }).click();

    // A service-level harness instance exists before any project.
    await fillHarnessForm(page, "Studio Harness");
    const studioId = await submitHarnessForm(page, "Studio Harness");

    const mainName = "E2E Project";
    await createProject(page, mainName);
    await writeBundle(info.projectsDir, mainName, projectBundle(mainName));
    await openOutline(page);
    await expect(unit(page, "alpha")).toBeVisible({ timeout: 20_000 });
    await expect(unit(page, "beta")).toBeVisible();
    await expect(unit(page, "cooldown")).toBeVisible();
    const requirement = harnessRequirement(page);
    await expect(requirement).toBeVisible();
    await expect(requirement).toHaveAttribute("data-bound-instance", studioId);

    // The project needs the user: Set up… leads to the consent review, which
    // also confirms the sole-instance proposal.
    await expect(page.getByTestId("toggle-project")).toHaveText("Set up…");
    await page.getByTestId("toggle-project").click();
    await expect(page.getByTestId("project-consent")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("consent-binding")).toContainText("Studio Harness");
    await expect(requirement).toHaveAttribute("data-bound-instance", studioId);

    await page.getByTestId("approve-project-consent").click();
    await expectRunning(page, { timeout: 20_000 });
    await expect(
      page.getByTestId("log-line").filter({ hasText: "hello from alpha" }).first(),
    ).toBeVisible({ timeout: 20_000 });

    // Running project: timers, a gateway-served artifact and unit-filtered logs.
    await openOutline(page);
    await expect(unit(page, "alpha")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("timer-row").filter({ hasText: "demo" })).toBeVisible({
      timeout: 20_000,
    });

    // The real gateway serves a built artifact into the sandboxed iframe.
    await expect(page.getByTestId("artifact-row")).toHaveAttribute("data-status", "ready", {
      timeout: 20_000,
    });
    await page.getByTestId("artifact-row").getByRole("button").first().click();
    await expect(page.getByTestId("artifact-panel")).toBeVisible();
    const artifactFrame = page.frameLocator("iframe");
    await expect(artifactFrame.getByRole("heading", { name: "E2E artifact" })).toBeVisible({
      timeout: 20_000,
    });

    // Renewals must keep the same page and its in-page state: a reload
    // would reset this counter. The shortened service TTL makes the
    // viewer renew three times while this waits.
    const bump = artifactFrame.getByRole("button", { name: "Bump counter" });
    await bump.click();
    await bump.click();
    await bump.click();
    await expect(artifactFrame.getByTestId("artifact-counter")).toHaveText("3");
    const firstSrc = await page.locator("iframe").getAttribute("src");
    await expect.poll(() => artifactRenewals, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
    expect(await page.locator("iframe").getAttribute("src")).toBe(firstSrc);
    await expect(artifactFrame.getByTestId("artifact-counter")).toHaveText("3");

    // Each created share URL is distinct, and revoking one removes it.
    await page.getByTestId("artifact-menu").click();
    await page.getByTestId("artifact-urls").click();
    await page.getByTestId("artifact-url-create").click();
    await expect(page.getByTestId("artifact-url-copy-value")).toContainText("/a/");
    const firstCopy = await page.getByTestId("artifact-url-copy-value").textContent();
    expect(firstCopy).toContain("http://127.0.0.1:");
    await page.getByTestId("artifact-url-create").click();
    await expect(page.getByTestId("artifact-url-copy-value")).toContainText("/a/");
    await expect(page.getByTestId("artifact-url-copy-value")).not.toHaveText(firstCopy ?? "");
    await expect(page.getByTestId("artifact-url-row")).toHaveCount(2);
    await page.getByTestId("artifact-url-row").first().getByTestId("artifact-url-revoke").click();
    await expect(page.getByTestId("artifact-url-row")).toHaveCount(1);
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();

    await page.getByTestId("log-unit-filter").selectOption({ label: "Run · alpha" });
    await expect(
      page.getByTestId("log-line").filter({ hasText: "hello from alpha" }).first(),
    ).toBeVisible();
    await expect(page.getByTestId("log-line").filter({ hasText: "hello from beta" })).toHaveCount(0);

    // Add a second harness instance.
    await fillHarnessForm(page, "Backup Harness");
    const backupId = await submitHarnessForm(page, "Backup Harness");

    // The project picker now offers both compatible OBS instances.
    await openProject(page, mainName);
    const picker = harnessRequirement(page).getByTestId("project-connection-picker");
    await expect(picker).toHaveValue(studioId);

    // Rebinding a running project warns and restarts it.
    await picker.selectOption(backupId);
    await expect(page.getByRole("dialog")).toContainText("restart");
    await page.getByRole("dialog").getByRole("button", { name: "Rebind" }).click();
    await expect(harnessRequirement(page)).toHaveAttribute("data-bound-instance", backupId, {
      timeout: 20_000,
    });
    await expectRunning(page, { timeout: 20_000 });

    // The service refuses to delete a bound instance.
    const rpc = new URL("/rpc", info.url);
    rpc.protocol = rpc.protocol === "https:" ? "wss:" : "ws:";
    rpc.searchParams.set("token", info.token);
    const runtime = await createAgentRuntime({
      kind: "websocket",
      label: "e2e assertions",
      rpcUrl: rpc.toString(),
      token: info.token,
    });
    let refused = false;
    try {
      await runtime.run(runtime.client.DeleteConnection({ id: backupId }));
    } catch {
      refused = true;
    } finally {
      await runtime.dispose();
    }
    expect(refused).toBe(true);

    // With two harness instances there is no proposal, so a new project needs connections.
    const needsName = "E2E Needs";
    await createProject(page, needsName);
    await writeBundle(info.projectsDir, needsName, projectBundle(needsName));
    await goHome(page);
    const needsRow = page.getByTestId("project-row").filter({ hasText: needsName });
    await expect(needsRow).toHaveAttribute("data-status", "needs-user", {
      timeout: 20_000,
    });

    // A failed change keeps the worker running and the status popover lists it.
    await openProject(page, mainName);
    await writeBundle(info.projectsDir, mainName, brokenBundle());
    const changeIssue = page.locator('[data-testid="project-issue"][data-issue-kind="change-not-applied"]');
    await expect(page.getByTestId("project-status")).toHaveAttribute("data-issues", /[1-9]/, {
      timeout: 20_000,
    });
    await expect(page.getByTestId("toggle-project")).toHaveText("Stop");
    await page.getByTestId("project-status").click();
    await expect(changeIssue).toBeVisible();
    await expect(changeIssue).toContainText("TS2322");
    await page.keyboard.press("Escape");

    await writeBundle(info.projectsDir, mainName, projectBundle(mainName));
    await expect(
      page.locator('[data-testid="project-status"]:not([data-issues="0"])'),
    ).toHaveCount(0, { timeout: 30_000 });
    await expectRunning(page, { timeout: 30_000 });

    // Cancelling a timer and editing project-level params both round-trip.
    const timer = page.getByTestId("timer-row").filter({ hasText: "demo" });
    await expect(timer).toBeVisible({ timeout: 20_000 });
    await timer.getByTestId("timer-cancel").click();
    await expect(timer).toHaveCount(0, { timeout: 10_000 });

    const greeting = page.getByTestId("project-param-greeting");
    await greeting.fill("hi");
    await greeting.press("Enter");
    await expect(greeting).toHaveValue("hi");

    const brbScene = page.locator(
      '[data-testid="project-param-option-scenes"][data-option="BRB"]',
    );
    await expect(brbScene).toBeChecked({ timeout: 20_000 });
    await brbScene.uncheck();
    await expect(brbScene).toHaveCount(0, { timeout: 20_000 });
    await expect(
      page.locator('[data-testid="project-param-option-scenes"][data-option="Game"]'),
    ).toBeChecked();

    expect(errors).toEqual([]);
});

test("real service: a topic tab lists the events a running project records", async ({ page }) => {
  test.slow();
  const info = readRealServiceInfo();
  test.skip(info === undefined, "real service was not started by globalSetup");
  if (info === undefined) return;
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${info.url}/?token=${encodeURIComponent(info.token)}`);
  await page.evaluate(() => localStorage.setItem("ballast.theme", "dark"));
  await page.reload();
  await appReady(page);

  // A harness connection: its local driver emits a tick a second and a chat
  // message every few seconds.
  await goConnections(page);
  await page.getByTestId("add-connection").click();
  await page.getByTestId("connection-integration").selectOption("harness");
  await page.getByTestId("connection-label").fill("E2E Harness");
  await page.getByTestId("create-connection-submit").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Connected", { exact: true })).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  const harnessId = await page
    .getByTestId("connection-row")
    .filter({ hasText: "E2E Harness" })
    .getAttribute("data-connection-id");

  const name = "E2E Ticks";
  await createProject(page, name);
  await writeBundle(info.projectsDir, name, tickBundle(name));
  const tick = unit(page, "tick");
  await expect(tick).toBeVisible({ timeout: 20_000 });

  // Earlier in this file left several harness instances behind, so bind this
  // project explicitly instead of relying on a sole-instance proposal.
  const picker = harnessRequirement(page).getByTestId("project-connection-picker");
  await expect(picker).toBeVisible({ timeout: 20_000 });
  if (harnessId === null) throw new Error("E2E Harness connection has no id");
  await picker.selectOption(harnessId);

  // Set up (consent for the binding) or Start, then wait for ticks.
  const action = page.getByTestId("toggle-project");
  await expect(action).toHaveText(/Set up…|Start/, { timeout: 20_000 });
  if ((await action.textContent())?.includes("Set up") === true) {
    await action.click();
    await expect(page.getByTestId("approve-project-consent")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("approve-project-consent").click();
  } else {
    await action.click();
  }
  await expectRunning(page, { timeout: 20_000 });

  await tick.getByRole("button").first().click();
  const view = page.getByTestId("topic-events");
  await expect(view).toHaveAttribute("data-state", "off", { timeout: 20_000 });

  await unit(page, "chat").getByRole("button").first().click();
  await expect(view).toHaveAttribute("data-topic", "chat");
  await expect(view).toHaveAttribute("data-state", "on", { timeout: 20_000 });
  const rows = page.getByTestId("topic-event");
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  // New messages arrive while the tab is open.
  const seen = await rows.count();
  await expect.poll(() => rows.count(), { timeout: 15_000 }).toBeGreaterThan(seen);
  await rows.first().click();
  await expect(page.getByTestId("topic-event-json")).toContainText('"text"');
  expect(errors).toEqual([]);
});
