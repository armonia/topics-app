import { expect, type Locator } from "@playwright/test";

/**
 * Brings a tab to the front, and leaves it alone when it is there already: a
 * click on the tab in front writes its address (TABSHEET-01), and that field
 * covers the tabs and the «+» beside it until it is closed.
 */
export async function bringTabForward(tab: Locator): Promise<void> {
  await expect(tab).toBeVisible({ timeout: 15_000 });
  if ((await tab.getAttribute("data-active")) !== "true") await tab.click({ timeout: 15_000 });
}
