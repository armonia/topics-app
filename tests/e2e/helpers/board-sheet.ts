import { expect, type Locator, type Page } from "@playwright/test";

/** On a phone the board's controls are in the sheet of the bar's button: opened here, and nothing to do on a wider
 *  window. `board` names which one, where two are mounted. */
export async function openBoardSheet(page: Page, board: Page | Locator = page): Promise<void> {
  const door = board.getByTestId("board-filters-open");
  if ((await door.count()) === 0 || (await door.getAttribute("aria-expanded")) === "true") return;
  await door.click();
  await expect(page.getByTestId("board-filters-sheet")).toBeVisible();
}

export async function closeBoardSheet(page: Page): Promise<void> {
  if ((await page.getByTestId("board-filters-sheet").count()) === 0) return;
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-filters-sheet")).toHaveCount(0);
}
