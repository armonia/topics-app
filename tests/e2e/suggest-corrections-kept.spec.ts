/**
 * WHAT WAS WRITTEN IS NEVER LEFT BEHIND (FILE-32): a note still half written
 * goes with the delivery, and a refusal that arrives late does not put the
 * delivered text back over what was typed since.
 *
 * @covers FILE-32
 */
import { videoIfAllowed } from "./helpers/recording";
import { expect, type Route } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { added, DRAFT, editor, field, lastUserMessage, select } from "./helpers/suggest";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

test.describe("what was written on a text is kept", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeEach(async ({ page, request }) => {
    topicName = `suggest-kept-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    sessionKey = `topic:${topicId.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "assistant", content: `\`\`\`text\n${DRAFT}\n\`\`\`` });
    await resetPaneStore(request, [topicId]);
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    await page.getByTestId("suggest-open").click();
    await expect(field(page)).toContainText("vi mando la bozza del volantino.");
  });
  test.afterEach(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test("a note half written survives another note's removal, and is delivered", async ({ page }) => {
    const note = async (words: string, text: string) => {
      await select(page, words);
      await page.getByTestId("suggest-note").click();
      await page.getByTestId("suggest-note-field").fill(text);
    };
    await note("Ciao a tutti", "troppo secco");
    await page.getByTestId("suggest-note-add").click();
    await note("sabato", "meglio domenica");
    // Removing the first leaves the one being written where it is.
    await editor(page).locator(".cm-suggest-note").click();
    await page.getByTestId("suggest-float").getByRole("button").click();
    await expect(page.getByTestId("suggest-note-field")).toHaveValue("meglio domenica");
    // A third phrase: the words typed are filed, not replaced.
    await note("volantino", "quale dei due?");
    await expect(editor(page).locator(".cm-suggest-note")).toHaveText("sabato");

    // Delivered without pressing «Add» on the last one.
    await page.getByTestId("suggest-send").click();
    await expect.poll(() => lastUserMessage(page, sessionKey), { timeout: 20_000 }).toContain("Note:\n- su «sabato»: meglio domenica\n- su «volantino»: quale dei due?\n");
  });

  test("a delivery refused late does not overwrite what was typed since", async ({ page }) => {
    let held: Route | null = null;
    await page.route("**/api/chat", (route) => { held = route; });
    await select(page, "bozza");
    await page.keyboard.type("versione");
    await page.getByTestId("suggest-send").click();
    await expect.poll(() => held !== null).toBe(true);

    // Opened again while the chat has not answered, and written in.
    await page.getByTestId("suggest-open").click();
    await select(page, "sabato");
    await page.keyboard.type("domenica");
    await expect(page.getByTestId("suggest-status")).toHaveText("Salvato");
    await held!.abort();
    await expect(page.getByText("Correzioni non consegnate")).toBeVisible();

    await page.reload();
    await expect(added(page).filter({ hasText: "domenica" })).toHaveCount(1, { timeout: 20_000 });
    await expect(added(page).filter({ hasText: "versione" })).toHaveCount(1);
  });
});
