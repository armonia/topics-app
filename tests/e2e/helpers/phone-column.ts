import { expect, type Locator, type Page } from "@playwright/test";
import { LAYOUT_MOBILE_WIDTH } from "../../../client/src/hooks/useMobile";

/**
 * THE PHONE'S ROW OF DOORS, from wherever the app is (MOBILE-CHROME-17).
 *
 * With a chat in front the row is not on screen: a person opens the column with
 * the button at the top left, and the row is there. Every other screen has it
 * already. A spec that needs a door asks here and gets it the same way.
 */
export const phoneBar = (page: Page): Locator => page.getByTestId("mobile-chrome-bar");

/** A finger where the context has one: `tap()` throws in a project without `hasTouch`. */
async function press(page: Page, at: Locator): Promise<void> {
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) await at.tap();
  else await at.click();
}

/** Opens the column over the screen in front, if it is not open yet. */
export async function openPhoneColumn(page: Page): Promise<void> {
  const open = page.locator('[data-sidebar][data-drawer="open"]');
  if (await open.count() === 0) {
    await press(page, page.getByTestId("sidebar-reopen").filter({ visible: true }).first());
    await expect(open).toHaveCount(1);
  }
  await expect(phoneBar(page)).toBeVisible();
}

/** The row on screen, the column opened on the way when a chat has it off. Off the phone it does nothing. */
export async function showPhoneBar(page: Page): Promise<Locator> {
  const bar = phoneBar(page);
  if ((page.viewportSize()?.width ?? Number.POSITIVE_INFINITY) >= LAYOUT_MOBILE_WIDTH) return bar;
  const chat = page.getByTestId("sidebar-reopen").filter({ visible: true });
  await expect(bar.or(chat).first()).toBeVisible({ timeout: 20_000 });
  if (!await bar.isVisible()) await openPhoneColumn(page);
  return bar;
}
