/** The doors of a chat's work and of its model, for the specs that need what is behind them. */
import { expect, type Locator, type Page } from "@playwright/test";

/** Opens the chat's work (the panel of a wide chat, the sheet of a narrow one) and gives it back. */
export async function openChatWork(page: Page): Promise<Locator> {
  const surface = page.locator('[data-testid="chat-work-panel"], [data-testid="chat-work-sheet"]');
  if (!(await surface.isVisible())) await page.getByTestId("chat-work-toggle").click();
  await expect(surface).toBeVisible();
  return surface;
}

/** Opens the panel of the model from the «+», where it always is: the pill shows only when the model is not the usual one. */
export async function openModelPanel(page: Page): Promise<Locator> {
  const panel = page.getByTestId("session-profile-panel");
  if (!(await panel.isVisible())) {
    await page.getByTestId("composer-add-menu").click();
    await page.getByTestId("composer-model-row").click();
  }
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel;
}
