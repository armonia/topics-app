/**
 * WHEN A CHAT ASKS THE AI FOR A NAME: at the end of a turn, never on opening.
 * The old chats with an automatic name are owed one, and asking as they open
 * would be a burst of calls at every start.
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { mockChatStream, unmockChatStream } from "./helpers/sse-helpers";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const FIRST = "Potresti sistemare la pagina dei contatti?";

/** The chats that asked for a name, in order. */
async function namesAsked(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route("**/api/topics/*/auto-name", async (route) => {
    asked.push(new URL(route.request().url()).pathname.split("/").at(-2)!);
    await route.fulfill({ json: { title: "", icon: "", suggestedProject: null } });
  });
  return asked;
}

test("CHAT-NAME-02: an old chat with an automatic name asks when its next answer ends, and one the person named never does", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-NAME-02" });
  test.info().annotations.push({ type: "spec", description: "CHAT-NAME-01" });
  const old = await createTopic(request, "New Chat");
  await patchTopic(request, old.id, { name: "Potresti sistemare la pagina dei", nameSource: "auto" });
  const theirs = await createTopic(request, "Pagina contatti");
  for (const { id } of [old, theirs]) {
    const sessionKey = `topic:${id.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: FIRST });
    await seedMessage(request, { sessionKey, role: "assistant", content: "Pagina sistemata." });
  }
  try {
    const asked = await namesAsked(page);
    for (const { id } of [theirs, old]) {
      await resetPaneStore(request, [id]);
      await page.goto(`${E2E_BASE}/topic/${id}`);
      // The page being left writes its open tabs once more as it goes, after the reset: the other chat can be
      // there too, in a tab behind. The answer to read is the one of the chat in front.
      const answer = (text: string) => page.getByTestId("message-content-assistant").getByText(text).filter({ visible: true });
      await expect(answer("Pagina sistemata.")).toHaveCount(1, { timeout: 20_000 });
      expect(asked, "opening a chat asks for nothing").toEqual([]);
      // After the opening: the mock answers for the history too.
      await mockChatStream(page, { chunks: ["Fatto ", "anche questo."], userMessage: "E il piede?" });
      const field = page.getByTestId("chat-message-input").locator("visible=true").first();
      await field.fill("E il piede?");
      await field.press("Enter");
      await expect(answer("Fatto anche questo.")).toHaveCount(1, { timeout: 15_000 });
      await unmockChatStream(page);
    }
    await expect.poll(() => asked, { timeout: 10_000 }).toEqual([old.id]);
  } finally {
    await resetPaneStore(request, []);
    for (const { id } of [old, theirs]) await deleteTopic(request, id).catch(() => {});
  }
});
