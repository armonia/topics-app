import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The phone home has no top row (MOBILE-CHROME-07): the Topics menu and the
 * bell sit at the head of the Profile pane. Opens it through the Profile door
 * and returns that head, so a phone test reaches `sidebar-topics-menu` and
 * `inbox-button` the way a person does.
 */
export async function openPhoneHomeTools(page: Page): Promise<Locator> {
  await page.getByTestId("mobile-chrome-profile").tap();
  const tools = page.getByTestId("profile-home-tools");
  await expect(tools).toBeVisible({ timeout: 15_000 });
  return tools;
}
