/**
 * A TAB THAT KEEPS NOTHING CLOSES AND IS GONE, with the setting the app ships
 * with: a closed chat keeps its row in the column until it is archived, a page
 * of the app and a new tab nothing was opened in do not. The suite runs with the
 * two-state model (`closeArchives: true`), where this cannot be seen.
 *
 * @covers TABPOS-02
 */
import { expect, test, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({
  serviceWorkers: "block", viewport: { width: 1440, height: 900 },
  storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "both", closeArchives: false }) }] }] },
});
test.describe.configure({ timeout: 90_000 });

const EMPTY = [
  { id: "__accounts__", type: "accounts" },
  { id: "__settings__", type: "settings" },
  { id: "__processes__", type: "processes" },
  { id: "__dashboard__", type: "dashboard" },
  { id: "__board__", type: "board" },
  { id: "browser:new-e2e-blank", type: "browser" },
];
const CHAT = "Menu della settimana";
const STAYS = "Prezzi di primavera";
let chat = "";
let stays = "";

test.beforeEach(async ({ request }) => {
  chat = (await createTopic(request, CHAT)).id;
  stays = (await createTopic(request, STAYS)).id;
  await resetPaneStore(request, []);
  const panes = [{ id: stays, type: "chat", topicId: stays }, { id: chat, type: "chat", topicId: chat }, ...EMPTY];
  await seedPaneStore(request, () => ({
    panes: Object.fromEntries(panes.map((p) => [p.id, { openedAt: Date.now(), ...p }])),
    groups: { "group:default": { id: "group:default", paneIds: panes.map((p) => p.id), splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
});
test.afterEach(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of [chat, stays]) await deleteTopic(request, id);
});

const tabs = (page: Page) => page.locator('[role="tab"][data-pane-id]').evaluateAll((els) => [...new Set(els.map((el) => (el as HTMLElement).dataset.paneId!))].sort());
const rows = (page: Page) => page.locator('[aria-label="Topics sidebar"] [data-order-id]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.orderId!).sort());
const shot = async (page: Page, name: string) => { if (process.env.E2E_EVIDENCE) await page.screenshot({ path: `test-results/daily-annoyances/${name}.png` }); };

test("TABPOS-02: pages of the app and an empty new tab leave no row, a chat does", async ({ page, request }) => {
  await goToApp(page);
  await expect.poll(() => tabs(page)).toEqual([chat, stays, ...EMPTY.map((p) => p.id)].sort());
  await shot(page, "tabs-open");
  for (const id of [...EMPTY.map((p) => p.id), chat]) {
    const tab = page.locator(`[role="tab"][data-pane-id="${id}"]`).first();
    await tab.hover();
    await tab.getByTestId("pane-tab-close").click();
    await expect(page.locator(`[role="tab"][data-pane-id="${id}"]`), id).toHaveCount(0, { timeout: 15_000 });
  }
  await shot(page, "tabs-closed");
  // The closed chat keeps its row; nothing else does, now and after a reload.
  await expect.poll(() => rows(page)).toEqual([chat, stays].sort());
  // The store is written after a pause: a reload before it would read the old one.
  await expect.poll(async () => {
    const { value } = (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).json()) as { value: { groups: Record<string, { paneIds: string[] }> } };
    return Object.values(value.groups).flatMap((g) => g.paneIds);
  }).toEqual([stays]);
  await page.reload();
  await expect.poll(() => tabs(page), { timeout: 20_000 }).toEqual([stays]);
  await expect.poll(() => rows(page)).toEqual([chat, stays].sort());
});
