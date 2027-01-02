/**
 * The sidebar row of a chat whose last message is a provider error line
 * ("⚠️ API 429: {json}") shows one readable sentence, never the raw JSON.
 * The spec seeds that exact last message, then takes the shots of the row at
 * 1440 and at 375 wide (the shots feed the `e2e-screens` artifact).
 *
 * @covers UPDATER-04
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { SIDEBAR_SELECTOR } from "./helpers/surfaces";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);

const RAW_ERROR =
  '⚠️ API 429: {"type":"error","error":{"type":"rate_limit_error","message":"All 6 accounts rate limited (retried 27 times)"}}';
const SENTENCE = "⚠️ Troppe richieste al servizio: riprova tra poco.";

test.describe("sidebar error preview", () => {
  let topicId = "";
  let topicName = "";

  test.beforeAll(async ({ request }) => {
    topicName = `error-preview-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    await request.post(`${E2E_BASE}/api/topics/${topicId}/system-message`, {
      data: { content: RAW_ERROR },
      ignoreHTTPSErrors: true,
    });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
    await expect
      .poll(async () => {
        const r = await request.get(`${E2E_BASE}/api/topics/previews`, { ignoreHTTPSErrors: true });
        if (!r.ok()) return false;
        const body = (await r.json()) as { previews?: Record<string, { text?: string }> };
        return !!body.previews?.[topicId]?.text;
      }, { timeout: 10_000, intervals: [100, 200, 400, 800] })
      .toBe(true);
  });

  async function shootRow(page: Page, width: number, height: number, name: string) {
    await page.setViewportSize({ width, height });
    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await page.goto("/");
    const sidebar = page.locator(SIDEBAR_SELECTOR);
    await sidebar.waitFor({ state: "attached", timeout: 20_000 });
    if (!(await sidebar.isVisible())) await page.keyboard.press("ControlOrMeta+b");
    await sidebar.waitFor({ state: "visible", timeout: 20_000 });
    const row = page.getByRole("treeitem", { name: topicName });
    await expect(row).toBeVisible({ timeout: 10_000 });
    const preview = row.locator('[data-testid="topic-preview"]');
    // The last message is on the row while nobody has read it.
    await stageAttention(ws, attentionUpdated(`topic:${topicId}`, { state: "finished", unread: 1 }));
    await expect(preview).toBeVisible({ timeout: 10_000 });
    await expect(preview).toHaveText(SENTENCE);
    await expect(preview).not.toContainText("{");
    await page.screenshot({ path: test.info().outputPath(name) });
  }

  test("a 429 error line reads as a sentence at 1440", async ({ page }) => {
    await shootRow(page, 1440, 900, "sidebar-error-1440.png");
  });

  test("a 429 error line reads as a sentence at 375", async ({ page }) => {
    await shootRow(page, 375, 812, "sidebar-error-375.png");
  });
});
