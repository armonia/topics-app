import { expect, type Locator, type Page } from "@playwright/test";

/**
 * One of the board's origin filters, wherever it is: on the row, or behind the
 * row's «N more» button when it does not fit whole. Opened here, closed with
 * Escape by `closeBoardFilters`.
 */
export async function boardFilter(page: Page, testId: string): Promise<Locator> {
  const chip = page.getByTestId(testId);
  const more = page.getByTestId("board-filters-more");
  await expect(page.getByTestId("board-origin-filters")).toBeVisible();
  await expect(chip.or(more).first()).toBeVisible();
  if ((await chip.count()) === 0) await more.click();
  await expect(chip).toBeVisible();
  return chip;
}

export async function closeBoardFilters(page: Page): Promise<void> {
  if ((await page.getByTestId("board-filters-more-panel").count()) === 0) return;
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-filters-more-panel")).toHaveCount(0);
}
