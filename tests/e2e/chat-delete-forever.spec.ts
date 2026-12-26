/**
 * «Delete forever» from the chat menu on the desktop: Cancel and Esc leave
 * everything, a confirmation removes the chat, and after a restart of the
 * server nothing of it is left in the API, the search, the disk or the engine
 * transcript, while a second chat that shares a file is intact. Fake data only.
 *
 * @nightly: it restarts the shared test server.
 * @covers CHAT-DELETE-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { dialog, expectGoneAfterRestart, expectUntouched, row, seed } from "./helpers/chat-delete";
import { beat } from "./helpers/evidence";
import { openTabSheet, revealInTabSheet } from "./helpers/tab-sheet";
import { goToApp } from "./helpers";
import { DESKTOP_VIEWPORT, VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ viewport: DESKTOP_VIEWPORT, video: VIDEO_ON });

test("Cancel and Esc leave everything; confirmed, nothing is left after a restart", async ({ page, request }) => {
  test.setTimeout(180_000);
  test.info().annotations.push({ type: "spec", description: "CHAT-DELETE-01" });
  const s = await seed(request, "desk");
  await goToApp(page);
  await page.keyboard.press("Escape");
  await expect(row(page, s.gone.name)).toBeVisible({ timeout: 15_000 });
  const ask = async () => {
    await row(page, s.gone.name).click({ button: "right" });
    await beat(page);
    await page.getByRole("menuitem", { name: "Elimina per sempre" }).click();
    await expect(dialog(page)).toBeVisible();
    await beat(page);
    await expect(dialog(page).getByRole("checkbox")).not.toBeChecked();
  };

  await ask();
  await expect(dialog(page)).toContainText(s.gone.name);
  await dialog(page).getByRole("button", { name: "Annulla" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await ask();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expectUntouched(request, s);

  // The chat's tab offers it too, inside its «Tab» level.
  await row(page, s.gone.name).click();
  await openTabSheet(page, page.getByRole("tab", { name: new RegExp(s.gone.name) }));
  await (await revealInTabSheet(page, "tab-sheet-delete-chat")).click();
  await expect(dialog(page)).toContainText(s.gone.name);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  await ask();
  await dialog(page).getByText(/^scheda /).click();
  await expect(dialog(page).getByRole("checkbox")).toBeChecked();
  await beat(page);
  await dialog(page).getByRole("button", { name: "Elimina per sempre" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, s.gone.name)).toHaveCount(0);
  await expect(row(page, s.kept.name)).toBeVisible();
  await expectGoneAfterRestart(request, s, { cardKept: false });
});
