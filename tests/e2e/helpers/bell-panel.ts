/**
 * The two places of the bell that are not open by default: the finished chats
 * (the History tab) and what asks nothing now (the Other section).
 */
import { expect, type Page } from "@playwright/test";
import { inboxBell } from "./phone-home-tools";

const panel = (page: Page) => page.getByTestId("inbox-panel");

/** Opens «Other» and its group `key`; does nothing where they are open already. */
export async function openOther(page: Page, key: string): Promise<void> {
  const section = panel(page).getByTestId("bell-other-toggle");
  await expect(section).toBeVisible({ timeout: 20_000 });
  if ((await section.getAttribute("aria-expanded")) !== "true") await section.click();
  const fold = panel(page).getByTestId(`bell-group-${key}`).getByTestId("bell-fold");
  await expect(fold).toBeVisible({ timeout: 20_000 });
  if ((await fold.getAttribute("aria-expanded")) !== "true") await fold.click();
}

/** Opens the bell on «Cronologia», asserts the finished rows are exactly `subjects`, closes it. A function is asked at each try: what is expected may still be on its way. */
export async function expectFinished(page: Page, subjects: readonly string[] | (() => readonly string[])): Promise<void> {
  await (await inboxBell(page)).click();
  await panel(page).getByTestId("inbox-tab-history").click();
  await expect(panel(page).getByTestId("inbox-panel-history")).toBeVisible();
  const rows = panel(page).getByTestId("inbox-finished").getByTestId("inbox-row");
  await expect(async () => {
    const shown = (await rows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.subject))).sort();
    expect(shown).toEqual([...(typeof subjects === "function" ? subjects() : subjects)].sort());
  }).toPass({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
}
