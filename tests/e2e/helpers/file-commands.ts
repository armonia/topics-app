import { expect, type Page } from "@playwright/test";

/** The Markdown preview of the file on screen: on the bar that carries its name, or in its sheet where the tabs leave no room (CHROME-UNDER-04). */
export async function showMarkdownPreview(page: Page): Promise<void> {
  const sheet = page.getByTestId("file-commands-open").filter({ visible: true }).first();
  const bar = page.getByTestId("file-bar-commands").filter({ visible: true }).first();
  await expect(sheet.or(bar).first()).toBeVisible();
  const inSheet = await sheet.isVisible();
  if (inSheet) await sheet.click();
  await page.getByRole("button", { name: /^(Preview|Anteprima) Markdown$/ }).filter({ visible: true }).first().click();
  if (inSheet) await page.keyboard.press("Escape");
}
