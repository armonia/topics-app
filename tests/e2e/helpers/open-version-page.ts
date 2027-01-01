import { expect, type Locator, type Page } from "@playwright/test";
import { openProfileMenu } from "./open-perf-panel";

/** The version as the menu says it: the tail of the help row. Which trigger opens the menu is `openProfileMenu`'s business. */
export async function reachVersion(page: Page): Promise<Locator> {
  await openProfileMenu(page);
  const tail = page.getByTestId("menu-version-tail");
  await expect(tail).toBeVisible({ timeout: 15_000 });
  return tail;
}

/** «Help and version», one press from the open menu: what the number cannot say is there, in words. */
export async function openVersionPage(page: Page): Promise<Locator> {
  await openProfileMenu(page);
  await page.getByTestId("menu-version").click();
  const section = page.getByTestId("settings-section-help");
  await expect(section).toBeVisible({ timeout: 15_000 });
  return section;
}
