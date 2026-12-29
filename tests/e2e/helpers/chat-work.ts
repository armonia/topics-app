/** The doors of a chat's work and of its model, for the specs that need what is behind them. */
import { expect, type Locator, type Page } from "@playwright/test";
import IT from "../../../client/src/lib/i18n-it";

/** The row over the composer, when it is there: with nothing to say and nothing to open its place is empty. */
export const WORK_LINE = '[data-testid="chat-work-row"]:not([data-empty])';

/** Opens the chat's work (the panel of a wide chat, the sheet of a narrow one) and gives it back. */
export async function openChatWork(page: Page): Promise<Locator> {
  const surface = page.locator('[data-testid="chat-work-panel"], [data-testid="chat-work-sheet"]');
  const toggle = page.getByTestId("chat-work-toggle").filter({ visible: true }).first();
  // Waited for first: a panel left open is drawn with the row, and a click on a toggle not yet there would shut it.
  await expect(surface.or(toggle).first()).toBeVisible({ timeout: 20_000 });
  if (!(await surface.isVisible())) await toggle.click();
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

/** The way to the model's panel that is always there, in the last chat on screen. */
export const modelDoor = (page: Page): Locator => page.getByTestId("composer-add-menu").filter({ visible: true }).last();

/** One click on the model: closes its panel when open, else goes in through the «+». Says nothing on what opens: a panel that fails to load is a case of its own. */
export async function clickModel(page: Page): Promise<void> {
  const pill = page.getByTestId("session-profile-pill").filter({ visible: true }).last();
  if ((await pill.count()) > 0 && (await pill.getAttribute("aria-expanded")) === "true") { await pill.click(); return; }
  await modelDoor(page).click();
  await page.getByTestId("composer-model-row").click();
}

/** Closing the model's panel gives the focus back to what stands for it: the pill when it is drawn, else the «+». */
export async function expectModelDoorFocused(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="session-profile-pill"]:focus, [data-testid="composer-add-menu"]:focus')).toHaveCount(1);
}

/** One of the rare gestures on the objective, behind its «⋯». */
export async function pickGoalAction(goal: Locator, name: string): Promise<void> {
  await goal.getByRole("button", { name: IT["goal.menu.title"] }).click();
  await goal.page().getByRole("menuitem", { name, exact: true }).click();
}
