import { expect, type Locator, type Page } from "@playwright/test";
import { LAYOUT_MOBILE_WIDTH } from "../../../client/src/hooks/useMobile";
import { showPhoneBar } from "./phone-column";

/**
 * The phone home has no top row (MOBILE-CHROME-07): the Topics menu and the
 * bell sit at the head of the Profile pane. Opens it through the Profile door
 * and returns that head, so a phone test reaches `sidebar-topics-menu` and
 * `inbox-button` the way a person does.
 *
 * A finger where the context has one, a click where it does not: several
 * phone-width specs run in projects without `hasTouch`, and `tap()` throws
 * there. Idempotent: with the head already on screen it is not toggled.
 *
 * ON SCREEN means with the drawer closed. When the Profile pane is the only one
 * the server remembers, a new device opens on the list (the drawer, right) with
 * that pane under it: `isVisible()` says yes, the head is covered, and every
 * press on it lands on the drawer. That was the «drawer in front of the menu»
 * seen now and then: which of the two came first, the pane or this check.
 */
export async function openPhoneHomeTools(page: Page): Promise<Locator> {
  const tools = page.getByTestId("profile-home-tools");
  const drawer = page.locator('[data-sidebar][data-drawer="open"]');
  if (await tools.isVisible() && await drawer.count() === 0) return tools;
  // In a chat the door is behind the column (MOBILE-CHROME-17).
  await showPhoneBar(page);
  const door = page.getByTestId("mobile-chrome-profile");
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  if (touch) await door.tap();
  else await door.click();
  await expect(tools).toBeVisible({ timeout: 15_000 });
  await expect(drawer).toHaveCount(0);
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
