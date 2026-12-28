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
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.setTimeout(180_000);

const tabsAt = (tabsPosition: "side" | "top") => ({
  cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition }) }] }],
});
const BAR_PLUS = '.pane-chrome-bar [data-testid="new-tab-button"]';
const COLUMN_PLUS = '[aria-label="Topics sidebar"] .sidebar-header [data-testid="new-tab-button"]';
const TITLE = '[data-testid="cell-title-tab"] [role="tab"]';
const visible = (page: Page, sel: string) => page.locator(`${sel}:visible`);

for (const tabs of ["side", "top"] as const) {
  test.describe(`tabs at the ${tabs}`, () => {
    test.use({ storageState: tabsAt(tabs) });

    test("the «+» of the bar, alone, split, and with the column closed", async ({ page, request }, info) => {
      const chat = await createTopic(request, `no-plus-${tabs}-${Date.now()}`);
      const browserId = `browser:no-plus-${tabs}-${Date.now()}`;
      const openedAt = Date.now();
      await page.routeWebSocket(/\/ws\/browser\//, () => {});
      // A new chat left empty closes by itself when another tab comes in front.
      const { topics } = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { id: string; sessionKey: string }> };
      const sessionKey = Object.values(topics).find((t) => t.id === chat.id)?.sessionKey;
      expect(sessionKey).toBeTruthy();
      await seedMessage(request, { sessionKey: sessionKey!, role: "user", content: "hello" });
      await seedPaneStore(request, () => ({
        panes: {
          [chat.id]: { id: chat.id, type: "chat", topicId: chat.id, title: chat.name, openedAt },
          [browserId]: { id: browserId, type: "browser", url: "http://no-plus.test/page", openedAt },
        },
        groups: { "group:default": { id: "group:default", paneIds: [chat.id, browserId], splitRatio: 1, splitAxis: "horizontal", activePaneId: chat.id } },
        projects: {},
      }));
      /** The column's row of one of the two: with the tabs on top it is in the strip. */
      const door = (name: string) => tabs === "side"
        ? page.locator('[role="treeitem"]').filter({ hasText: name }).first()
        : page.locator('.pane-chrome-bar [role="tab"]').filter({ hasText: name }).first();
      const shot = (step: string) => page.screenshot({ path: info.outputPath(`${step}-${tabs}.png`), animations: "disabled" });
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await goToApp(page);
        for (const [kind, front, name] of [["browser", browserId, "no-plus.test"], ["chat", chat.id, chat.name]] as const) {
          await door(name).click({ timeout: 20_000 });
          if (tabs === "top") {
            await expect(visible(page, BAR_PLUS)).toHaveCount(1, { timeout: 20_000 });
          } else {
            await expect(page.locator(TITLE)).toHaveAttribute("data-pane-id", front, { timeout: 20_000 });
            await expect.soft(page.locator(BAR_PLUS)).toHaveCount(0, { timeout: 1500 });
          }
          await expect(visible(page, COLUMN_PLUS)).toHaveCount(1);
          await shot(`title-${kind}-1440`);
        }
        if (tabs === "top") return;

        // Two cells, the browser on the right.
        await door("no-plus.test").click({ button: "right" });
        await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
        await page.getByRole("menuitem", { name: /^(Apri a destra|Open on the right)$/ }).click();
        await expect(page.locator("[data-cell-lit]")).toHaveCount(2, { timeout: 10_000 });
        for (const width of [1440, 1024, 768]) {
          await page.setViewportSize({ width, height: 900 });
          await expect.soft(page.locator(BAR_PLUS)).toHaveCount(0, { timeout: 1500 });
          await shot(`split-${width}`);
        }

        // The column closed: none on the titles either.
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByTestId("sidebar-collapse").click();
        await expect(page.getByTestId("sidebar-reopen")).toBeVisible();
        await expect.soft(page.locator(BAR_PLUS)).toHaveCount(0, { timeout: 1500 });
        await shot("split-column-closed-1440");
        await page.getByTestId("sidebar-reopen").click();

        // The column's own opens one, and the two cells stay.
        await visible(page, COLUMN_PLUS).click();
        await expect.poll(() => page.locator(TITLE).evaluateAll((els, known) =>
          els.filter((el) => !known.includes(el.getAttribute("data-pane-id") ?? "")).length, [chat.id, browserId])).toBe(1);
        await expect(page.locator("[data-cell-lit]")).toHaveCount(2);
        await shot("split-new-tab-1440");
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });

    test("on a phone the title holds none", async ({ page, request }, info) => {
      const chat = await createTopic(request, `no-plus-phone-${tabs}-${Date.now()}`);
      try {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`/tab/chat/${chat.id}`);
        await expect(page.locator(".pane-chrome-bar").first()).toBeAttached({ timeout: 20_000 });
        await expect.soft(page.locator(BAR_PLUS)).toHaveCount(0, { timeout: 1500 });
        await page.screenshot({ path: info.outputPath(`title-phone-390-${tabs}.png`), animations: "disabled" });
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  });
}
