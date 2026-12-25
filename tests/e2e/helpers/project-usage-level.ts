import { expect, type Locator, type Page } from "@playwright/test";

/** Opens «Consumi e limiti» from the project's menu already on screen, and hands back its level. */
export async function openProjectUsage(page: Page): Promise<Locator> {
  const row = page.getByTestId("project-usage");
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.getByTestId("project-quota-limit")).toBeVisible({ timeout: 15_000 });
  return page.getByTestId("project-usage-menu");
}
