import { expect, type Page } from "@playwright/test";

/** ⌘T, then Enter on the empty field: an empty chat where the new tab was (NEWTAB-ARC-03). */
export async function newEmptyChat(page: Page): Promise<void> {
  await page.keyboard.press("Meta+t");
  await expect(page.locator('[data-testid="browser-new-tab-input"]:visible')).toBeFocused({ timeout: 10_000 });
  await page.keyboard.press("Enter");
}
