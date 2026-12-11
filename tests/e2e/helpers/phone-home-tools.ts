import { expect, type Locator, type Page } from "@playwright/test";
import { LAYOUT_MOBILE_WIDTH } from "../../../client/src/hooks/useMobile";

/**
 * The phone home has no top row (MOBILE-CHROME-07): the Topics menu and the
 * bell sit at the head of the Profile pane. Opens it through the Profile door
 * and returns that head, so a phone test reaches `sidebar-topics-menu` and
 * `inbox-button` the way a person does.
 *
 * A finger where the context has one, a click where it does not: several
 * phone-width specs run in projects without `hasTouch`, and `tap()` throws
 * there. Idempotent: with the head already on screen it is not toggled.
 */
export async function openPhoneHomeTools(page: Page): Promise<Locator> {
  const tools = page.getByTestId("profile-home-tools");
  if (await tools.isVisible()) return tools;
  const door = page.getByTestId("mobile-chrome-profile");
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  if (touch) await door.tap();
  else await door.click();
  await expect(tools).toBeVisible({ timeout: 15_000 });
  return tools;
}

/**
 * The bell, wherever the screen keeps it: the column's header on the desktop,
 * the head of the Profile pane on the phone (opened on the way).
 */
export async function inboxBell(page: Page): Promise<Locator> {
  const phone = (page.viewportSize()?.width ?? Number.POSITIVE_INFINITY) < LAYOUT_MOBILE_WIDTH;
  return phone ? (await openPhoneHomeTools(page)).getByTestId("inbox-button") : page.getByTestId("inbox-button").first();
}
