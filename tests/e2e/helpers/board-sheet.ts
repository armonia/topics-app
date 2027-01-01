import { expect, type Locator, type Page } from "@playwright/test";

/** What the bar has no room for is in the sheet of its button (CHROME-UNDER-04): opened here. `board` names which one, where two are mounted. */
export async function openBoardSheet(page: Page, board: Page | Locator = page): Promise<void> {
  const door = board.getByTestId("board-filters-open");
  // Every board has it: while the columns are read again the bar is away for a moment.
  await expect(door.first()).toBeVisible();
  if ((await door.getAttribute("aria-expanded")) === "true") return;
  await door.click();
  await expect(page.getByTestId("board-filters-sheet")).toBeVisible();
}

export async function closeBoardSheet(page: Page): Promise<void> {
  if ((await page.getByTestId("board-filters-sheet").count()) === 0) return;
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-filters-sheet")).toHaveCount(0);
}

/** A command of the board wherever this bar keeps it: on the bar, or in the sheet, which is then opened. */
export async function boardCommand(page: Page, testId: string): Promise<Locator> {
  const command = page.getByTestId(testId).first();
  await expect(page.getByTestId("board-filters-open").first()).toBeVisible();
  if (!(await command.isVisible())) await openBoardSheet(page);
  await expect(command).toBeVisible();
  return command;
}

/** A switch of the board pressed where it is, and the sheet away again. */
export async function pressOnBoard(page: Page, testId: string): Promise<void> {
  await (await boardCommand(page, testId)).click();
  await closeBoardSheet(page);
}

/** Picks a view, a grouping, a level: clicked where it is, checked, and the sheet away again. */
export async function chooseOnBoard(page: Page, testId: string): Promise<void> {
  const command = await boardCommand(page, testId);
  await command.click();
  await expect(command).toHaveAttribute("aria-checked", "true");
  await closeBoardSheet(page);
}

/** The board's settings, from the gear wherever this bar keeps it. With the sheet open a press on the bar only closes the sheet, so it is opened only when the gear is in it. */
export async function openBoardSettings(page: Page): Promise<void> {
  const gear = page.getByTitle(/Impostazioni avvio automatico|Auto-dispatch settings/).first();
  await expect(page.getByTestId("board-filters-open").first()).toBeVisible();
  if (!(await gear.isVisible())) await openBoardSheet(page);
  await gear.click();
}

/** The settings away again, and the sheet they were opened from: with either of them open the next press on the page only closes it. */
export async function closeBoardSettings(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-settings-menu")).toHaveCount(0);
  await closeBoardSheet(page);
}

/** On a project's board: its own cards or every project's, two buttons of the sheet. */
export async function showOnBoard(page: Page, scope: "Questo progetto" | "Tutti i progetti"): Promise<void> {
  await openBoardSheet(page);
  await page.getByTestId("board-filters-sheet").getByRole("button", { name: scope, exact: true }).click();
  await closeBoardSheet(page);
}
