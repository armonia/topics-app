/**
 * THE USER MENU AND THE SETTINGS PAGE UNDER A REAL FINGER: taps, not clicks, on a
 * phone and on a tablet. The six rows are pressed one by one, then every section
 * from the index and back; every command big enough, nothing out sideways.
 *
 * Runs in `webkit` too: the phone and the tablet this is for are Safari.
 *
 * @covers USERMENU-01, USERMENU-09, SETPAGE-08
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SETTINGS_SECTIONS } from "../../client/src/components/SettingsPage/settingsIndex";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";

hermetic(test);

/** The place each row of the menu opens; `null` = wherever the page was left. */
const ROWS: ReadonlyArray<readonly [string, string | null]> = [
  ["account-identity", "people"], ["menu-usage", null], ["menu-people", "people"],
  ["topics-menu-settings-row", null], ["menu-system-status", "system"], ["menu-version", "help"],
];

/** Commands a finger cannot hit: 21 px above and below its middle the press must still land on it, whatever is drawn. */
const small = (root: Locator) => root.evaluate((el) => [...el.querySelectorAll<HTMLElement>('button, a[href], input:not([type="file"]), [role="radio"]')]
  .filter((c) => {
    if (!c.checkVisibility() || c.getBoundingClientRect().height >= 44 || c.getBoundingClientRect().height === 0) return false;
    c.scrollIntoView({ block: "center" });
    const r = c.getBoundingClientRect();
    return [-21, 21].some((off) => {
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2 + off);
      return !(hit && (c.contains(hit) || hit.closest("label")?.contains(c)));
    });
  })
  .map((c) => `${c.dataset.testid ?? c.textContent?.slice(0, 30)} ${Math.round(c.getBoundingClientRect().height)}`));

for (const device of [
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true },
  { name: "tablet", viewport: { width: 834, height: 1112 }, isMobile: false },
] as const) {
  test.describe(device.name, () => {
    test.use({ viewport: device.viewport, isMobile: device.isMobile, hasTouch: true });
    const phone = device.name === "phone";

    async function tapMenu(page: Page): Promise<Locator> {
      const door = phone ? (await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu") : page.getByTestId("identity-me-profile");
      await expect(door).toBeInViewport({ timeout: 20_000 });
      // The face, not the middle: there the memory figure has a page of its own.
      await door.tap(phone ? {} : { position: { x: 16, y: 16 } });
      const menu = page.getByTestId(phone ? "sidebar-topics-menu-panel" : "profile-menu");
      await expect(menu).toBeVisible();
      return menu;
    }

    test(`USERMENU-09f: ${device.name}: each of the six rows opens its place at the first tap`, async ({ page }) => {
      await goToApp(page);
      expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches), "a finger, not a narrow desktop").toBe(true);
      for (const [row, place] of ROWS) {
        const menu = await tapMenu(page);
        for (const [id] of ROWS) await expect(menu.getByTestId(id)).toBeVisible();
        expect(await small(menu), "rows under a finger").toEqual([]);
        await menu.getByTestId(row).tap();
        await expect(menu).toHaveCount(0);
        if (row === "menu-usage") await expect(page.getByTestId("dashboard-pane")).toBeVisible({ timeout: 15_000 });
        else await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 15_000 });
        if (place) await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", place);
      }
    });

    test(`SETPAGE-08f: ${device.name}: every section from the index with a tap, and a choice made by finger stays`, async ({ page }) => {
      await goToApp(page);
      await (await tapMenu(page)).getByTestId("menu-version").tap();
      const pane = page.getByTestId("settings-pane");
      await expect(pane).toHaveAttribute("data-place", "help");
      const back = async () => {
        await page.getByTestId("settings-back").tap();
        await expect(pane).toHaveAttribute("data-place", "index");
      };
      // Index, then page: on the phone and on a tablet beside the column alike.
      await back();
      const seen: Record<string, string[]> = {};
      for (const section of SETTINGS_SECTIONS) {
        await pane.getByTestId(`settings-nav-${section}`).tap();
        await expect(pane).toHaveAttribute("data-place", section);
        await expect(page.getByTestId(`settings-section-${section}`)).toBeVisible({ timeout: 15_000 });
        const less = await small(page.getByTestId(`settings-section-${section}`));
        if (less.length) seen[section] = less;
        expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth), `${section}: sideways`).toBeLessThanOrEqual(0);
        await back();
      }
      expect(seen, "commands under a finger").toEqual({});

      await pane.getByTestId("settings-nav-appearance").tap();
      await page.getByTestId("settings-theme-dark").tap();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await page.reload();
      await expect(page.locator("html")).toHaveClass(/dark/);
    });
  });
}
