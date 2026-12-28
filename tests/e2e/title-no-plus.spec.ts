/**
 * WITH THE TABS AT THE SIDE THE «+» IS AT THE TOP OF THE COLUMN, and only there.
 *
 * The owner (28/12): "sometimes I still see the + in the top bar, but it should
 * be only in the version with the bar on top". It was on every cell's title but
 * a project's: alone and split, on a chat and on a browser.
 *
 * @covers PLUS-01
 */
import { test, expect, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, seedPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const tabsAt = (tabsPosition: "side" | "top") => ({
  cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition }) }] }],
});
const SETTINGS = `${E2E_BASE}/api/ui-state/settings`;
const BAR_PLUS = '.pane-chrome-bar [data-testid="new-tab-button"]';
const COLUMN_PLUS = '[aria-label="Topics sidebar"] .sidebar-header [data-testid="new-tab-button"]';
const TITLE = '[data-testid="cell-title-tab"] [role="tab"]';
const visible = (page: Page, sel: string) => page.locator(`${sel}:visible`);

for (const tabs of ["side", "top"] as const) {
  test.describe(`tabs at the ${tabs}`, () => {
    test.use({ storageState: tabsAt(tabs) });

    // The server's copy of the settings wins over the browser's at boot, and a
    // page writes its own there a second after a change: the run at the side
    // left "side" on the server and the next one, on top, opened at the side.
    let before: Record<string, unknown> = {};
    test.beforeEach(async ({ page, request }) => {
      const res = await request.get(SETTINGS);
      before = res.ok() ? ((await res.json()) as { value?: Record<string, unknown> } | null)?.value ?? {} : {};
      expect((await request.put(SETTINGS, { data: { ...before, tabsPosition: tabs } })).ok()).toBe(true);
      await page.route("**/api/ui-state/settings", (route) =>
        route.request().method() === "PUT" ? route.fulfill({ json: { ok: true } }) : route.fallback());
    });
    // "both" is where the suite starts (helpers/tabs-position.ts).
    test.afterEach(async ({ request }) => {
      await request.put(SETTINGS, { data: { tabsPosition: "both", ...before } });
    });

    test("the «+» of the bar, alone, split, and with the column closed", async ({ page, request }, info) => {
      const chat = await createTopic(request, `no-plus-${tabs}-${Date.now()}`);
      const browserId = `browser:no-plus-${tabs}-${Date.now()}`;
      const openedAt = Date.now();
      await page.routeWebSocket(/\/ws\/browser\//, () => {});
      await seedPaneStore(request, () => ({
        panes: {
          [chat.id]: { id: chat.id, type: "chat", topicId: chat.id, title: chat.name, openedAt },
          [browserId]: { id: browserId, type: "browser", url: "http://no-plus.test/page", openedAt },
        },
        groups: { "group:default": { id: "group:default", paneIds: [chat.id, browserId], splitRatio: 1, splitAxis: "horizontal", activePaneId: chat.id } },
        projects: {},
      }));
      /** The row of one of the two in the column; with the tabs on top, its tab in the strip. */
      const door = (kind: "browser" | "chat") => tabs === "top"
        ? page.locator(`.pane-chrome-bar [role="tab"][data-pane-id="${kind === "chat" ? chat.id : browserId}"]`).first()
        : kind === "chat"
          ? page.locator(`[role="treeitem"][aria-label="${chat.name}"]`).first()
          : page.locator('[data-row-name="browser"]').filter({ hasText: "no-plus.test" }).first();
      const shot = (step: string) => page.screenshot({ path: info.outputPath(`${step}-${tabs}.png`), animations: "disabled" });
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goToApp(page);
        for (const [kind, front] of [["browser", browserId], ["chat", chat.id]] as const) {
          await door(kind).click({ timeout: 20_000 });
          if (tabs === "top") {
            await expect(visible(page, BAR_PLUS)).toHaveCount(1, { timeout: 20_000 });
          } else {
            await expect(page.locator(TITLE)).toHaveAttribute("data-pane-id", front, { timeout: 20_000 });
            await expect(page.locator(BAR_PLUS)).toHaveCount(0);
          }
          await expect(visible(page, COLUMN_PLUS)).toHaveCount(1);
          await shot(`title-${kind}-1440`);
        }
        if (tabs === "top") return;

        // Two cells, the chat on the right.
        await door("chat").click({ button: "right" });
        await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
        await page.getByRole("menuitem", { name: /^(Apri a destra|Open on the right)$/ }).click();
        await expect(page.locator("[data-split-card]")).toHaveCount(2, { timeout: 10_000 });
        await expect(page.locator(TITLE)).toHaveCount(2);
        await expect(page.locator(BAR_PLUS)).toHaveCount(0);
        await shot("split-1440");

        // The column closed: none on the titles either.
        await page.getByTestId("sidebar-collapse").click();
        await expect(visible(page, '[data-testid="sidebar-reopen"]').first()).toBeVisible();
        await expect(page.locator(BAR_PLUS)).toHaveCount(0);
        await shot("split-column-closed-1440");
        await visible(page, '[data-testid="sidebar-reopen"]').first().click();

        // The column's own opens a tab, and the two cells stay.
        await visible(page, COLUMN_PLUS).click();
        await expect.poll(() => page.locator(TITLE).evaluateAll((els, known) =>
          els.filter((el) => !known.includes(el.getAttribute("data-pane-id") ?? "")).length, [chat.id, browserId])).toBe(1);
        await expect(page.locator("[data-split-card]")).toHaveCount(2);
        await shot("split-new-tab-1440");

        // A tablet, upright and on its side.
        for (const width of [1024, 768]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(page.locator(BAR_PLUS)).toHaveCount(0);
          await shot(`split-${width}`);
        }
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });

    if (tabs === "side") test("a new tab and the usage page hold no «+» either", async ({ page }, info) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      const none = async (step: string) => {
        await page.screenshot({ path: info.outputPath(`${step}-1440.png`), animations: "disabled" });
        await expect(visible(page, BAR_PLUS)).toHaveCount(0);
      };
      await page.keyboard.press("Meta+n");
      await expect(page.locator('[data-testid="browser-new-tab"]:visible')).toBeVisible({ timeout: 20_000 });
      await none("new-tab");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } })));
      await expect(page.locator(TITLE).filter({ hasText: "Consumi" })).toBeVisible({ timeout: 20_000 });
      await none("usage");
    });

    test("on a phone the title holds none", async ({ page, request }, info) => {
      const chat = await createTopic(request, `no-plus-phone-${tabs}-${Date.now()}`);
      try {
        await page.setViewportSize({ width: 390, height: 844 });
        await goToApp(page);
        // The phone lands on the list: the title is on screen only inside the chat.
        const list = page.locator('[data-sidebar][data-drawer="open"]');
        await list.getByText(chat.name, { exact: true }).first().click({ timeout: 20_000 });
        await expect(page.locator('.pane-chrome-bar [data-testid="mobile-pane-title-text"]:visible')).toHaveText(chat.name);
        await expect(list).toHaveCount(0);
        await expect(page.locator(BAR_PLUS)).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`title-phone-390-${tabs}.png`), animations: "disabled" });
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  });
}
