/**
 * ONE MEASURE, ONE VOCABULARY FOR THE CONTEXT.
 *
 * The chat's inspector and System > Harness opened on that chat show the same
 * six layers with the same weights. `/api/context/analyze` is NOT mocked: the
 * two screens are compared on what the real server answers. Only the agents'
 * registry is faked, because this server has no channel agents and two of the
 * pictures are theirs.
 *
 * The pictures (inspector, Harness of the chat, Harness of the agents, the
 * agent page) are attached to the report and written under
 * `test-results/visual-proof/`, the folder the CI uploads for the design-system
 * gate (openspec/changes/context-layers/visual-proof.json): its four widths,
 * plus the 390 px phone.
 *
 * @covers CTX-LAYERS-01, CTX-LAYERS-02
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { CONTEXT_LAYERS, type ContextLayer } from "../../shared/context-layers";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";

hermetic(test);

const TOLERANCE = 0.01;
const LAYER_NAMES = ["Base di Topics", "Regole dell’utente", "Agente", "Strumenti", "Memoria", "Turno"];
// Longer than the 200 characters of a preview: an editor filled from the preview would cut it.
const PROMPT = `${"You review pull requests and answer in one line. ".repeat(12)}END-OF-PROMPT`;
const RULES_FILE = join(E2E_HOME, ".claude", "CLAUDE.md");
const SKILL_DIR = join(E2E_HOME, ".claude", "skills", "layers-probe");
let wroteRules = false;

const AGENT = {
  id: "main", name: "Alpha", job: "Role", workspace: "/tmp/main", persona: { "IDENTITY.md": "# Alpha", "SOUL.md": "" },
  accounts: [], chats: [], jobs: [], model: { engine: null, perChannel: {} },
};
const PERSONA = {
  layers: [
    { name: "base", tokens: 1200, content: "" }, { name: "rules", tokens: 800, content: "" }, { name: "profile", tokens: 100, content: "" },
    { name: "identity", tokens: 300, content: "" },
    { name: "agent", tokens: 500, content: "", files: [{ name: "SOUL.md", tokens: 400 }, { name: "AGENTS.md", tokens: 100 }] },
  ],
};
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

test.beforeAll(() => {
  if (!existsSync(RULES_FILE)) {
    mkdirSync(join(E2E_HOME, ".claude"), { recursive: true });
    writeFileSync(RULES_FILE, "Always answer in the language of the question. ".repeat(20));
    wroteRules = true;
  }
  mkdirSync(SKILL_DIR, { recursive: true });
  writeFileSync(join(SKILL_DIR, "SKILL.md"), "---\nname: layers-probe\ndescription: A skill that only gives the tools layer a weight\n---\nBody.\n");
});
test.afterAll(() => {
  if (wroteRules) rmSync(RULES_FILE, { force: true });
  rmSync(SKILL_DIR, { recursive: true, force: true });
});

let topicId = "";
let topicName = "";
test.beforeEach(async ({ page, request }) => {
  topicName = `Layers ${Date.now()}`;
  topicId = (await createTopic(request, topicName, { systemPrompt: PROMPT })).id;
  const memory = await request.put(`${E2E_BASE}/api/memory/${topicId}`, { data: { content: "The release goes out on Monday. ".repeat(10) }, ignoreHTTPSErrors: true });
  expect(memory.ok()).toBe(true);
  await resetPaneStore(request, [topicId]);
  await page.route("**/api/agent-config", (r) => r.fulfill(json({ health: { ok: true, text: "ok" }, routes: [], issues: [], agents: [AGENT] })));
  await page.route("**/api/agent-config/persona**", (r) => r.fulfill(json(PERSONA)));
});
test.afterEach(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId).catch(() => {});
});

async function weights(page: Page, prefix: string): Promise<Record<ContextLayer, number>> {
  const out = {} as Record<ContextLayer, number>;
  for (const id of CONTEXT_LAYERS) {
    const cell = page.getByTestId(`${prefix}-${id}`);
    await expect(cell).toHaveAttribute("data-tokens", /^\d+$/, { timeout: 15_000 });
    out[id] = Number(await cell.getAttribute("data-tokens"));
  }
  return out;
}

async function shot(page: Page, info: TestInfo, name: string) {
  const path = `test-results/visual-proof/context-layers-${name}.png`;
  await page.screenshot({ path, animations: "disabled" });
  await info.attach(name, { path, contentType: "image/png" });
}

async function openInspector(page: Page) {
  await page.getByTestId("chat-input-context-ring").first().click();
  await expect(page.getByTestId("context-inspector")).toBeVisible({ timeout: 15_000 });
}

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

const SIZES = [
  { width: 375, height: 812 }, { width: 390, height: 844 }, { width: 768, height: 1024 },
  { width: 1440, height: 900 }, { width: 3440, height: 1440 },
];
for (const size of SIZES) {
  test(`the inspector and Harness weigh a chat the same at ${size.width}px`, async ({ page }, info) => {
    test.info().annotations.push({ type: "spec", description: "CTX-LAYERS-01" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openTopic(page, topicName);
    await page.getByTestId("chat-input-context-ring").first().waitFor({ state: "visible", timeout: 15_000 });
    // The chat is opened from the column, which a phone keeps closed: the width changes after.
    await page.setViewportSize(size);

    await openInspector(page);
    const inspector = page.getByTestId("context-inspector");
    const inChat = await weights(page, "context-layer");
    for (const id of ["base", "rules", "agent", "tools", "memory"] as const) expect(inChat[id], id).toBeGreaterThan(0);
    expect(inChat.agent).toBe(Math.round(PROMPT.length / 4));
    await expect(inspector.locator('[data-testid^="context-section-"]')).toHaveCount(CONTEXT_LAYERS.length);
    for (const [i, name] of LAYER_NAMES.entries()) {
      await expect(inspector.locator('[data-testid^="context-section-"]').nth(i)).toHaveAttribute("aria-label", name);
    }
    await expect(page.getByTestId("context-layer-turn")).toContainText("cresce a ogni turno");
    // An empty chat keeps the composer mid-page: the header must still be on screen.
    await expect(page.getByTestId("context-open-harness")).toBeInViewport({ ratio: 1 });
    await shot(page, info, `inspector-${size.width}`);

    await page.getByTestId("context-open-harness").click();
    await expect(page.getByTestId("chat-harness")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("context-inspector")).toHaveCount(0);
    await expect(page.getByTestId("chat-harness-title")).toContainText(topicName);
    const inHarness = await weights(page, "harness-weight");
    for (const id of CONTEXT_LAYERS) {
      expect(Math.abs(inHarness[id] - inChat[id]), `${id}: ${inChat[id]} in the chat, ${inHarness[id]} in Harness`).toBeLessThanOrEqual(inChat[id] * TOLERANCE);
    }
    expect(await noSideScroll(page)).toBe(true);
    await shot(page, info, `harness-chat-${size.width}`);
    if (size.width === 375 || size.width === 1440) {
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      await shot(page, info, `harness-chat-${size.width}-dark`);
      await page.emulateMedia({ colorScheme: "light" });
      await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    }
    // The two places that open another section read as links, and stay buttons.
    for (const id of ["tools", "memory"] as const) {
      const place = page.getByTestId(`harness-where-${id}`).getByRole("button");
      await expect(place, id).toHaveCSS("text-decoration-line", "underline");
    }

    await page.getByTestId("chat-harness-back").click();
    await expect(page.getByTestId("system-harness")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("harness-agent-chip")).toHaveCount(1);
    expect(await noSideScroll(page)).toBe(true);
    await shot(page, info, `harness-agents-${size.width}`);

    // A chip opens the agent's own reading: same names, same grouping.
    await page.getByTestId("harness-agent-chip").click();
    const agentContext = page.getByTestId("agent-context");
    await expect(agentContext).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("agent-context-layer-rules")).toHaveAttribute("data-tokens", "900");
    await expect(page.getByTestId("agent-context-layer-agent")).toHaveAttribute("data-tokens", "800");
    await expect(agentContext).toContainText("Regole dell’utente");
    await expect(agentContext).toContainText("SOUL.md");
    expect(await noSideScroll(page)).toBe(true);
    await shot(page, info, `agent-context-${size.width}`);
  });
}

test("the prompt is edited whole from the inspector, and a source switched off leaves the count", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CTX-LAYERS-02" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await openTopic(page, topicName);
  await openInspector(page);
  const before = await weights(page, "context-layer");

  const promptRow = page.locator('[data-testid="context-source-row"][data-source="prompt:system"]');
  await promptRow.getByTestId("context-source-edit").click();
  const editor = promptRow.getByTestId("context-source-editor");
  await expect(editor).toHaveValue(PROMPT);
  const longer = `${PROMPT}\n${"One more rule. ".repeat(20)}`;
  await editor.fill(longer);
  await promptRow.getByTestId("context-source-save").click();
  await expect(page.getByTestId("context-layer-agent")).toHaveAttribute("data-tokens", String(Math.round(longer.length / 4)), { timeout: 10_000 });
  const saved = await (await request.get(`${E2E_BASE}/api/topics/${topicId}`, { ignoreHTTPSErrors: true })).json() as { topic: { systemPrompt: string } };
  expect(saved.topic.systemPrompt).toBe(longer);

  const memoryRow = page.locator('[data-testid="context-source-row"][data-source="memory:topic"]');
  const memoryTokens = before.memory;
  await memoryRow.getByTestId("context-source-toggle").click();
  await expect.poll(async () => (await weights(page, "context-layer")).memory, { timeout: 10_000 }).toBeLessThan(memoryTokens);

  // With no prompt at all the row stays, so there is always a place to write one.
  await promptRow.getByTestId("context-source-edit").click();
  await editor.fill("");
  await promptRow.getByTestId("context-source-save").click();
  await expect(page.getByTestId("context-layer-agent")).toHaveAttribute("data-tokens", "0", { timeout: 10_000 });
  await expect(promptRow.getByTestId("context-source-edit")).toBeVisible();
  await expect(promptRow.getByTestId("context-source-toggle")).toHaveCount(0);
});
