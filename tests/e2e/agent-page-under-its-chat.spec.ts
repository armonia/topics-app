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
  seedPaneStore,
  waitForTopicVisible,
} from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { beat } from "./helpers/evidence";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

test.describe("an agent's page under its chat", () => {
  test.describe.configure({ timeout: 90_000 });

  let readingId = "";
  let workingId = "";

  test.beforeAll(async ({ request }) => {
    const stamp = String(Date.now()).slice(-4);
    readingId = (await createTopic(request, `Newsletter di gennaio ${stamp}`)).id;
    workingId = (await createTopic(request, `Preventivo stampa volantini ${stamp}`)).id;
  });

  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request);
    if (workingId) await deleteTopic(request, workingId);
    if (readingId) await deleteTopic(request, readingId);
  });

  test("chat not on screen: no new pane, and the page is in its window", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-06" });
    // The other chat has its tab, never visited here: it is not mounted.
    await resetPaneStore(request, [readingId, workingId]);
    await goToApp(page);
    await waitForTopicVisible(page, readingId, { timeout: 15_000 });
    await page.locator(`[data-pane-id="${readingId}"], [data-topic-id="${readingId}"]`).first().click();
    await expect(page.locator('[data-testid="chat-panel"]').first()).toBeVisible({ timeout: 15_000 });
    await beat(page, 800);

    const res = await request.post(`${E2E_BASE}/api/topics/${encodeURIComponent(workingId)}/browser/open-pane`, {
      data: { url: "data:text/html,<title>Listino stampa</title><h1>Listino stampa</h1>" },
      ignoreHTTPSErrors: true,
      timeout: 45_000,
    });
    expect(res.ok()).toBe(true);
    await beat(page, 2500);
    await expect(page.locator('[data-pane-id^="browser:"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="topic-browser-tab"]')).toHaveCount(0);

    // Under its own chat in the sidebar, counted and then listed.
    const chip = page.getByRole("treeitem", { name: /Preventivo stampa volantini/ }).getByTestId("topic-pages-chip");
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await beat(page, 1500);
    await chip.click();
    const row = page.locator(`[data-testid="topic-page-row"][data-context-id="${workingId}"]`);
    await expect(row).toBeVisible();
    await beat(page, 1500);

    await row.click();
    await expect(page.locator('[data-testid="topic-browser-tab"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.locator('[data-pane-id^="browser:"]')).toHaveCount(0);
    await beat(page, 2500);
  });

  test("phone: the tab stays when the page is filed as a sheet elsewhere", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-06" });
    await page.setViewportSize({ width: 390, height: 844 });
    await resetPaneStore(request, [readingId]);
    await goToApp(page);
    const res = await request.post(`${E2E_BASE}/api/topics/${encodeURIComponent(readingId)}/browser/open-pane`, {
      data: { url: "data:text/html,<h1>Phone page</h1>" },
      ignoreHTTPSErrors: true,
      timeout: 45_000,
    });
    expect(res.ok()).toBe(true);
    const panel = page.locator(`[data-testid="browser-pane"][data-browser-pane="${readingId}"]`).first();
    await expect(panel).toBeAttached({ timeout: 20_000 });
    await beat(page, 1500);

    // What the desktop does when it files the page in the chat's window.
    const filed = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${readingId}`, {
      data: {
        mode: "min",
        tabs: [{ contextId: readingId, url: "data:text/html,<h1>Phone page</h1>", title: "", openedBy: "agent" }],
        activeContextId: readingId,
        promoted: [],
      },
      ignoreHTTPSErrors: true,
    });
    expect(filed.ok()).toBe(true);
    // The frame shows nothing on a phone, so a later one that does is the
    // barrier: frames arrive in order, and the tab is judged after both.
    const renamed = await request.patch(`${E2E_BASE}/api/topics/${encodeURIComponent(readingId)}`, {
      data: { name: "E2E-Renamed-after" },
      ignoreHTTPSErrors: true,
    });
    expect(renamed.ok()).toBe(true);
    await expect(page.getByText("E2E-Renamed-after").first()).toBeAttached({ timeout: 10_000 });
    await expect(panel).toBeAttached();
    await beat(page, 1500);
  });

  test("a doubled page on screen without focus stays where it is", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-06" });
    const paneId = `browser:${workingId}`;
    const url = "data:text/html,<h1>Doubled page</h1>";
    await resetPaneStore(request, [readingId]);
    // An earlier scenario left a sheet: the window starts empty.
    const emptied = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${workingId}`, {
      data: { mode: "min", tabs: [], activeContextId: null, promoted: [] },
      ignoreHTTPSErrors: true,
    });
    expect(emptied.ok()).toBe(true);
    await seedPaneStore(request, () => ({
      panes: {
        [readingId]: { id: readingId, type: "chat", topicId: readingId },
        [paneId]: { id: paneId, type: "browser", url },
      },
      groups: { "group:default": { id: "group:default", paneIds: [readingId, paneId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await goToApp(page);
    const shell = page.locator(`[data-find-pane="${paneId}"]`);
    await page.locator(`[data-pane-id="${paneId}"]`).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
    await page.getByRole("menuitem", { name: /^(Dividi a destra|Split right)$/ }).click();
    await expect(page.locator("[data-split-card]")).toHaveCount(2, { timeout: 10_000 });
    await page.locator('[data-testid="chat-panel"] textarea').first().click();
    await expect(shell).toBeVisible();

    // Left before the record is written: what follows is a first read, at load.
    await page.goto("about:blank");
    const filed = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${workingId}`, {
      data: { mode: "min", tabs: [{ contextId: workingId, url, title: "", openedBy: "agent" }], activeContextId: workingId, promoted: [] },
      ignoreHTTPSErrors: true,
    });
    expect(filed.ok()).toBe(true);
    await goToApp(page);
    await expect(shell).toBeVisible({ timeout: 20_000 });
    // The barrier: a frame sent now is applied after what the load asked for.
    const renamed = await request.patch(`${E2E_BASE}/api/topics/${encodeURIComponent(readingId)}`, {
      data: { name: "Newsletter di febbraio" },
      ignoreHTTPSErrors: true,
    });
    expect(renamed.ok()).toBe(true);
    await expect(page.getByText("Newsletter di febbraio").first()).toBeAttached({ timeout: 10_000 });
    await expect(shell).toBeVisible();
  });
});
