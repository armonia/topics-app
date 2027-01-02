/**
 * CORRECT A TEXT WHERE IT IS READ (FILE-32).
 *
 * A text block of a finished reply is corrected in place: a word replaced,
 * letters and a whole line removed, a line added, a paste that arrives as plain
 * text, a note, one change taken back. A reload, and another device with
 * nothing of its own, find it all; a refused save is said and loses nothing.
 * The chat then receives the same corrections letter for letter.
 *
 * Runs on the desktop project, on WebKit (the engine of the shell) and at phone
 * width. A gesture in time, so the video is the proof.
 *
 * @covers FILE-32
 */
import { videoIfAllowed } from "./helpers/recording";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { added, DRAFT, editor, field, lastUserMessage, paste, select, struck } from "./helpers/suggest";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ video: videoIfAllowed("on") });
test.describe.configure({ timeout: 120_000, mode: "serial" });

test.describe("correct a text block of a reply", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeAll(async ({ request }) => {
    topicName = `suggest-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    sessionKey = `topic:${topicId.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "scrivimi la mail per il volantino" });
    await seedMessage(request, { sessionKey, role: "assistant", content: `Ecco la bozza:\n\n\`\`\`text\n${DRAFT}\n\`\`\`` });
  });
  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("every gesture, a reload, another device, and the delivery", async ({ page }) => {
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    await page.getByTestId("suggest-open").click();
    await expect(field(page)).toContainText("vi mando la bozza del volantino.");
    await expect(page.getByTestId("suggest-send")).toBeDisabled();

    // Replace a word: what was there stays struck, what is typed is marked.
    await select(page, "bozza");
    await page.keyboard.type("versione");
    await expect(struck(page).first()).toHaveText("bozza");
    await expect(added(page).first()).toHaveText("versione");

    // Remove one letter: only that letter is struck.
    await select(page, "comunne", "start");
    for (let i = 0; i < "comun".length; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Backspace");
    await expect(struck(page).filter({ hasText: /^n$/ })).toHaveCount(1);

    // Remove a whole line.
    await select(page, "Questa riga va tolta.", "start");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Backspace");
    await expect(struck(page).filter({ hasText: "Questa riga va tolta." })).toHaveCount(1);
    await expect(struck(page).filter({ hasText: "↵" })).toHaveCount(1);

    // Another word, to be taken back on its own below.
    await select(page, "sabato");
    await page.keyboard.type("domenica");

    // Add a line, by paste: words come in, their markup does not, and ⌘B does nothing.
    await select(page, "mattina.", "end");
    await page.keyboard.press("Enter");
    await paste(page, "Portate **una** sedia.");
    // Twice: ⌘B is also the app's shortcut for the sidebar, and on a phone that is a drawer over the text.
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.press("ControlOrMeta+b");
    await expect(added(page).filter({ hasText: "Portate **una** sedia." })).toHaveCount(1);
    await expect(field(page).locator("b, strong")).toHaveCount(0);

    // A note on a phrase.
    await select(page, "Ciao a tutti");
    await page.getByTestId("suggest-note").click();
    await page.getByTestId("suggest-note-field").fill("troppo secco");
    await page.getByTestId("suggest-note-add").click();
    await expect(editor(page).locator(".cm-suggest-note")).toHaveText("Ciao a tutti");
    // The note is read back from its words.
    await editor(page).locator(".cm-suggest-note").click();
    await expect(page.getByTestId("suggest-float")).toContainText("troppo secco");

    // Take back one change only.
    await added(page).filter({ hasText: "domenica" }).click();
    await page.getByTestId("suggest-undo").click();
    await expect(field(page)).toContainText("Ci vediamo sabato mattina.");
    await expect(added(page).filter({ hasText: "versione" })).toHaveCount(1);

    // A save that fails is said, and the text stays.
    await page.route("**/api/ui-state/suggest-*", (route) => (route.request().method() === "PUT" ? route.abort() : route.fallback()));
    await select(page, "sabato");
    await page.keyboard.type("domenica");
    await expect(page.getByTestId("suggest-status")).toContainText("Non salvato sul server");
    await page.unroute("**/api/ui-state/suggest-*");
    await expect(page.getByTestId("suggest-status")).toHaveText("Salvato", { timeout: 15_000 });

    const marks = await field(page).innerText();

    // A reload: still open, still all there.
    await page.reload();
    await expect(added(page).filter({ hasText: "versione" })).toHaveCount(1, { timeout: 20_000 });
    expect(await field(page).innerText()).toBe(marks);

    // A device with nothing of its own reads it from the server.
    await page.evaluate(() => {
      sessionStorage.removeItem("suggest-open");
      for (const key of Object.keys(localStorage)) if (key.startsWith("suggest-")) localStorage.removeItem(key);
    });
    await page.reload();
    await page.getByTestId("suggest-open").click();
    await expect(added(page).filter({ hasText: "versione" })).toHaveCount(1);
    expect(await field(page).innerText()).toBe(marks);

    // Deliver. The chat gets the same corrections, letter for letter.
    await page.getByTestId("suggest-send").click();
    await expect(editor(page)).toHaveCount(0);
    const expected = [
      "Ho corretto il testo che comincia con «Ciao a tutti,».",
      "",
      "1. Riga 2, in «vi mando la bozza del volantino.»",
      "   Prima: «bozza»",
      "   Dopo: «versione»",
      "",
      "2. Riga 3, in «Il paese comunne ci aspetta.»",
      "   Prima: «comunne»",
      "   Dopo: «comune»",
      "",
      "3. Riga 4, in «Questa riga va tolta.»",
      "   Tolto: «Questa riga va tolta.↵»",
      "",
      "4. Riga 5, in «Ci vediamo sabato mattina.»",
      "   Prima: «sabato»",
      "   Dopo: «domenica»",
      "",
      "5. Riga 5, in «Ci vediamo sabato mattina.»",
      "   Aggiunto: «↵Portate **una** sedia.»",
      "",
      "Note:",
      "- su «Ciao a tutti»: troppo secco",
      "",
      "Verificale una per una. Per ciascuna dimmi se è entrata, se è entrata cambiata o se non è entrata, e perché. Poi riscrivi il testo nuovo in un blocco di testo.",
    ].join("\n");
    await expect.poll(() => lastUserMessage(page, sessionKey), { timeout: 20_000 }).toBe(expected);

    // And the text it started from is where it was.
    await expect(page.locator(".code-block-wrapper pre").first()).toHaveText(DRAFT);
  });
});
