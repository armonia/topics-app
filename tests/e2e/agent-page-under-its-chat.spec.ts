/**
 * AN AGENT'S PAGE BELONGS TO ITS CHAT, ON SCREEN OR NOT (TOPIC-BROWSER-06).
 *
 * The agent of a chat nobody is showing opens a page: the layout of whoever is
 * reading another chat does not change, and the page is waiting, minimized, in
 * the window of its own chat. Before the fix it became a pane of its own.
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import {
  createTopic,
  deleteTopic,
  resetPaneStore,
  closeAllBrowserContexts,
  waitForTopicVisible,
} from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { beat } from "./helpers/evidence";

hermetic(test);
test.use({ video: "on" });

test.describe("an agent's page under its chat", () => {
  test.describe.configure({ timeout: 90_000 });

  let readingId = "";
  let workingId = "";

  test.beforeAll(async ({ request }) => {
    readingId = (await createTopic(request, `E2E-Reading-${Date.now()}`)).id;
    workingId = (await createTopic(request, `E2E-Working-${Date.now()}`)).id;
  });

  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request);
    if (workingId) await deleteTopic(request, workingId);
    if (readingId) await deleteTopic(request, readingId);
  });

  test("chat not on screen: no new pane, and the page is in its window", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-06" });
    await resetPaneStore(request, [readingId]);
    await goToApp(page);
    await waitForTopicVisible(page, readingId, { timeout: 15_000 });
    await page.locator(`[data-pane-id="${readingId}"], [data-topic-id="${readingId}"]`).first().click();
    await expect(page.locator('[data-testid="chat-panel"]').first()).toBeVisible({ timeout: 15_000 });
    await beat(page, 800);

    const res = await request.post(`${E2E_BASE}/api/topics/${encodeURIComponent(workingId)}/browser/open-pane`, {
      data: { url: "data:text/html,<h1>Agent page</h1>" },
      ignoreHTTPSErrors: true,
      timeout: 45_000,
    });
    expect(res.ok()).toBe(true);
    await beat(page, 2500);
    await expect(page.locator('[data-pane-id^="browser:"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="topic-browser-tab"]')).toHaveCount(0);

    await page.locator(`[data-topic-id="${workingId}"]`).first().click();
    await expect(page.locator('[data-testid="topic-browser-tab"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.locator('[data-pane-id^="browser:"]')).toHaveCount(0);
    await beat(page, 2500);
  });
});
