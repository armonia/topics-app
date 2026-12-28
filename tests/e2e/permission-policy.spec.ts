import { mkdirSync } from "node:fs";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { openHomePanel } from "./helpers/user-menu";
import IT from "../../client/src/lib/i18n-it";
import { bannerLog, stubBannersAndWindow } from "./helpers/attention";
import { topicSubject } from "../../shared/attention";
import { VIDEO_ON } from "./video-evidence";


// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants the
// surfaces this card touched at four widths, committed as the visual proof.
const SHOTS = "test-results/visual-proof";
const PROOF_WIDTHS = [375, 768, 1440, 3440] as const;

async function proofShots(page: Page, name: string, ready?: Locator) {
  mkdirSync(SHOTS, { recursive: true });
  const original = page.viewportSize() ?? { width: 1280, height: 800 };
  for (const width of PROOF_WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    // The surface must be in the frame at THIS width before the shot, never skeletons from the resize.
    // A new width can replace the node between finding it and scrolling to it: find it again.
    if (ready) {
      await expect(async () => {
        await ready.scrollIntoViewIfNeeded({ timeout: 2_000 });
        await expect(ready).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
    }
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` });
  }
  await page.setViewportSize(original);
}

hermetic(test);

const BASE = E2E_BASE;

/**
 * «Approva per me»: how a person chooses who answers permission requests.
 *
 * The composer no longer carries a four-level picker. The choice lives in
 * Settings (an app-wide default and a per-project override with plain-words
 * rules) and in the topic's own settings. The composer shows a small label
 * ONLY when the topic overrides the default; a request the reviewer flags
 * reaches the person with its note and the «always allow in this project» exit.
 *
 * It is a BEHAVIOUR (several states, one flow): video on, the .webm is the proof.
 *
 * Requirement ids follow openspec/changes/approva-per-me. The change ships no
 * client requirement yet, so the flow is tied to the chain (PERMPOL-01) and to
 * the project-scoped grant (PERMPOL-06).
 *
 * @covers PERMPOL-01
 * @covers PERMPOL-06
 * @covers TDRAFT-01
 */
test.use({ video: VIDEO_ON });

const TOOL = "mcp__gateway__kiwi__search-flight";
const TOOL_INPUT = { flyFrom: "NAP", flyTo: "RAK" };
const TOOL_CALL_ID = "toolu_policy_flow";
const NOTE = "Reaches an external service: needs your call.";
const RULES = "Ask me before anything that books or pays.";

/**
 * The real road of «Approva per me»: nothing is painted or noted by the test.
 * The server's reviewer flags the request (a command too long to be read whole
 * is a fixed flag, no model involved) and it must reach the person in the OS
 * banner, the bell and the chat.
 *
 * Declared first: the flow below moves the app-wide default, and this one needs
 * the fresh default.
 *
 * @covers PERMPOL-01
 */
test("a request the reviewer cannot approve reaches the person: banner, bell and chat", async ({ page, request }) => {
  const name = `flagged-${Date.now()}`;
  const topicId = (await createTopic(request, name)).id;
  try {
    const all = await request.get(`${BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const { topics } = (await all.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    const sessionKey = Object.values(topics).find((t) => t.id === topicId)!.sessionKey;
    const toolUseId = "toolu_policy_real_flag";
    const input = { command: `npm publish --tag ${"x".repeat(4_100)}` };
    const toolCall = { id: toolUseId, name: "Bash", args: input, status: "running" as const, startedAt: Date.now() };
    await seedMessage(request, { sessionKey, role: "user", content: "publish it" });
    await seedMessage(request, { sessionKey, role: "assistant", content: "Publishing:", toolCalls: [toolCall], blocks: [{ kind: "tool", toolCall }] });

    await stubBannersAndWindow(page);
    await resetPaneStore(page.request, [topicId]);
    await goToApp(page);
    await expect(page.getByTestId("inbox-button")).toBeVisible({ timeout: 15_000 });

    const decided = (async () => {
      for (let legs = 0; legs < 200; legs++) {
        const r = await request.post(`${BASE}/api/sessions/${encodeURIComponent(sessionKey)}/permission`, {
          data: { toolName: "Bash", input, toolUseId, legMs: 800 }, ignoreHTTPSErrors: true, timeout: 60_000,
        });
        const body = (await r.json()) as { decision?: string; pending?: boolean; cancelled?: boolean };
        if (!body.pending) return body;
      }
      throw new Error("the bridge polled 200 times without a decision");
    })();
    decided.catch(() => {});

    await expect.poll(async () => (await bannerLog(page)).map((b) => `${b.title} ${b.body}`).join("|"), { timeout: 15_000, message: "no OS banner" }).toContain(name);

    await page.getByTestId("inbox-button").click();
    const row = page.getByTestId("inbox-panel").locator(`li[data-subject="${topicSubject(topicId)}"]`);
    await expect(row).toContainText("Permesso:", { timeout: 15_000 });
    await expect(row.getByTestId("bell-allow")).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto(`/topic/${topicId}`);
    const panel = page.getByTestId(`tool-permission-${toolUseId}`);
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId("tool-permission-reviewer-note")).toContainText("request too long to review");
    await panel.getByTestId(`tool-permission-allow-${toolUseId}`).click();
    expect((await decided).decision).toBe("allow");
  } finally {
    await deleteTopic(request, topicId).catch(() => {});
  }
});

test.describe.serial("Permission policy", () => {
  const stamp = Date.now();
  const projectPath = canonicalTmpDir(`e2e-permission-policy-${stamp}`);
  const projectName = "Travel desk";
  const topicName = `policy-${stamp}`;
  let projectId = "";
  let topicId = "";
  let sessionKey = "";
  let previousGlobal: string | null = null;

  test.beforeAll(async ({ request }) => {
    mkdirSync(projectPath, { recursive: true });
    const settings = await request.get(`${BASE}/api/app-settings`, { ignoreHTTPSErrors: true });
    previousGlobal = ((await settings.json()) as { settings: { defaultPermissionPolicy?: string | null } }).settings.defaultPermissionPolicy ?? null;
    const registered = await request.post(`${BASE}/api/projects`, { data: { name: projectName, path: projectPath }, ignoreHTTPSErrors: true });
    expect(registered.ok(), await registered.text()).toBe(true);
    projectId = ((await registered.json()) as { id: string }).id;
    topicId = (await createTopic(request, topicName, { projectPath })).id;
    const all = await request.get(`${BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const { topics } = (await all.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
    expect(sessionKey, "the topic needs a sessionKey").toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    if (projectId) await request.delete(`${BASE}/api/projects/${projectId}`, { ignoreHTTPSErrors: true }).catch(() => {});
    await request.put(`${BASE}/api/app-settings`, { data: { defaultPermissionPolicy: previousGlobal }, ignoreHTTPSErrors: true }).catch(() => {});
    await request.delete(`${BASE}/api/tool-grants/${encodeURIComponent(TOOL)}`, { ignoreHTTPSErrors: true }).catch(() => {});
    removeTmpDir(projectPath);
  });

  /** Picks an option of a Select by its accessible name and the option's visible text. */
  async function choose(page: Page, trigger: Locator, optionText: string) {
    await trigger.click();
    await page.getByRole("option", { name: optionText, exact: true }).click();
  }

  async function projectFromServer(page: Page): Promise<{ permissionPolicy?: string | null; permissionRules?: string | null } | undefined> {
    const res = await page.request.get(`${BASE}/api/projects`, { ignoreHTTPSErrors: true });
    const body = (await res.json()) as { projects: { id: string; permissionPolicy?: string | null; permissionRules?: string | null }[] };
    return body.projects.find((p) => p.id === projectId);
  }

  test("Settings: a global default and a project override with rules, both saved", async ({ page }) => {
    await goToApp(page);
    await page.keyboard.press("Escape");
    const tools = await openHomePanel(page, "tools");
    const section = tools.getByTestId("settings-permission-policy");
    await expect(section).toBeVisible({ timeout: 15_000 });
    await section.getByTestId("settings-permission-policy-toggle").click();

    // Tightening only: a looser app-wide default is the verified person's, an anonymous test client gets 403.
    await choose(page, section.getByRole("combobox", { name: IT["permissionPolicy.global.label"], exact: true }), IT["permissionPolicy.ask.label"]);
    await expect
      .poll(async () => ((await (await page.request.get(`${BASE}/api/app-settings`, { ignoreHTTPSErrors: true })).json()) as { settings: { defaultPermissionPolicy?: string | null } }).settings.defaultPermissionPolicy, { timeout: 10_000 })
      .toBe("ask");

    // With more than one project the section offers a project select first.
    const projectPicker = section.getByRole("combobox", { name: IT["permissionPolicy.project.label"], exact: true });
    if ((await projectPicker.count()) > 0) await choose(page, projectPicker, projectName);
    const block = section.getByTestId("settings-permission-project");
    await expect(block).toBeVisible();
    const override = block.getByRole("combobox", { name: new RegExp(`^${IT["permissionPolicy.project.label"]}: `) });
    await choose(page, override, IT["permissionPolicy.review.label"]);
    await block.getByLabel(IT["permissionPolicy.rules.label"]).fill(RULES);

    // Half-written rules are a draft: still there after a reload, before any save.
    await page.reload();
    await goToApp(page);
    await page.keyboard.press("Escape");
    await (await openHomePanel(page, "tools")).getByTestId("settings-permission-policy-toggle").click();
    if ((await projectPicker.count()) > 0) await choose(page, projectPicker, projectName);
    const rules = block.getByLabel(IT["permissionPolicy.rules.label"]);
    await expect(rules).toHaveValue(RULES);
    await proofShots(page, "settings-permissions", rules);
    await block.getByTestId("permission-rules-save").click();

    await expect.poll(async () => (await projectFromServer(page))?.permissionPolicy, { timeout: 10_000 }).toBe("review");
    await expect.poll(async () => (await projectFromServer(page))?.permissionRules, { timeout: 10_000 }).toBe(RULES);
  });

  test("Topic: no label with the default, the label after an override from the topic settings, and no picker", async ({ page, chatPage }) => {
    await resetPaneStore(page.request, [topicId]);
    await goToApp(page);
    // The chat lives inside its project: the permalink opens it.
    await page.goto(`/topic/${topicId}`);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

    // The topic follows the default: nothing in the composer, and the old picker is gone.
    await expect(page.getByTestId("composer-add-menu")).not.toHaveAttribute("data-departs");
    await expect(page.getByTestId("composer-autonomy")).toHaveCount(0);

    // Override from the topic's settings (context menu on its tab).
    // The permalink makes its own pane id, so the tab is found by its title.
    // `[data-pane-id]` sits only on the tab element itself; the `pane-tab-` prefix
    // also matches its inner slots (slot, label, agents, stop), not the tab.
    const tab = page.locator("[data-pane-id]").filter({ hasText: new RegExp(`^\\s*${topicName}`) }).first(); // the project tab name also contains the topic name
    await expect(tab).toBeVisible({ timeout: 10_000 });
    await tab.click({ button: "right" });
    await page.getByTestId("tab-sheet-chat-settings").click();
    const radios = page.getByRole("radiogroup", { name: IT["permissionPolicy.topic.title"] });
    await expect(radios).toBeVisible({ timeout: 10_000 });
    await expect(radios.getByTestId("permission-policy-follow")).toHaveAttribute("aria-checked", "true");
    await radios.getByTestId("permission-policy-ask").click();
    await expect(radios.getByTestId("permission-policy-ask")).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Salva", exact: true }).click();

    // The «+» is lit while the chat departs from the usual permissions, and says which ones in its first rows.
    const more = page.getByTestId("composer-add-menu");
    await expect(more).toHaveAttribute("data-departs", "", { timeout: 10_000 });
    // Saved, the settings stay open over the chat: closed first, as a person would.
    await page.keyboard.press("Escape");
    await expect(radios).toHaveCount(0);
    await more.click();
    const label = page.getByTestId("composer-permission-policy");
    await expect(label).toBeVisible({ timeout: 10_000 });
    await expect(label).toContainText(IT["permissionPolicy.ask.label"]);
    await proofShots(page, "composer-label");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("composer-autonomy")).toHaveCount(0);
  });

  test("Topic settings: after Save with «follow the project» and with every policy, Save turns off and closing asks nothing", async ({ page, chatPage }) => {
    await resetPaneStore(page.request, [topicId]);
    await goToApp(page);
    await page.goto(`/topic/${topicId}`);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    const tab = page.locator("[data-pane-id]").filter({ hasText: new RegExp(`^\\s*${topicName}`) }).first();
    for (const choice of ["follow", "ask", "review", "auto-apply", "yolo", "follow"]) {
      await tab.click({ button: "right" });
      await page.getByTestId("tab-sheet-chat-settings").click();
      const radios = page.getByRole("radiogroup", { name: IT["permissionPolicy.topic.title"] });
      await expect(radios).toBeVisible({ timeout: 10_000 });
      await radios.getByTestId(`permission-policy-${choice}`).click();
      const save = page.getByRole("button", { name: "Salva", exact: true });
      await save.click();
      await expect(save).toBeDisabled({ timeout: 5_000 });
      await page.getByRole("dialog", { name: /^Impostazioni di/ }).getByRole("button", { name: "Chiudi", exact: true }).click();
      await expect(page.getByRole("dialog", { name: /^Impostazioni di/ })).toHaveCount(0);
    }
  });

  test("A flagged request shows the reviewer's note and «always allow in this project»; one click decides", async ({ page, chatPage, request }) => {
    const toolCall = {
      id: TOOL_CALL_ID,
      name: TOOL,
      args: TOOL_INPUT,
      status: "awaiting_permission" as const,
      startedAt: Date.now() - 3_000,
      permissionRequest: { toolName: TOOL, input: TOOL_INPUT, requestedAt: Date.now() - 3_000, reviewerNote: NOTE },
    };
    await seedMessage(request, { sessionKey, role: "user", content: "search a flight" });
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "Searching:",
      toolCalls: [toolCall],
      blocks: [{ kind: "text", text: "Searching:" }, { kind: "tool", toolCall }],
    });

    // The bridge: a short probe leg opens the request server-side, then it polls until decided.
    const leg = (ms: number) =>
      request.post(`${BASE}/api/sessions/${encodeURIComponent(sessionKey)}/permission`, {
        data: { toolName: TOOL, input: TOOL_INPUT, toolUseId: TOOL_CALL_ID, legMs: ms },
        ignoreHTTPSErrors: true,
        timeout: 60_000,
      });
    const ready = leg(120);
    const decided = (async () => {
      await ready;
      for (let legs = 0; legs < 200; legs++) {
        const body = (await (await leg(800)).json()) as { decision?: string; pending?: boolean };
        if (!body.pending) return body;
      }
      throw new Error("the bridge polled 200 times without a decision");
    })();

    await resetPaneStore(page.request, [topicId]);
    await goToApp(page);
    // The chat lives inside its project: the permalink opens it.
    await page.goto(`/topic/${topicId}`);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

    const panel = page.locator(`[data-testid="tool-permission-${TOOL_CALL_ID}"]`);
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId("tool-permission-reviewer-note")).toContainText(NOTE);
    const always = panel.getByTestId(`tool-permission-allow_always_project-${TOOL_CALL_ID}`);
    await expect(always).toBeVisible();
    await expect(always).toHaveText(IT["permission.decision.allow_always_project.label"]!);
    await proofShots(page, "permission-request", panel);

    await ready;
    await always.click();
    // The CLI only ever hears `allow`: «in this project» is Topics' own word.
    expect((await decided).decision).toBe("allow");
  });
});
