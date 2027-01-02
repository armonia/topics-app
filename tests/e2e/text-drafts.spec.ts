import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { DESKTOP, shoot } from "./helpers/visual-proof";

hermetic(test);

/**
 * The free answer typed under a pinned open question survives a reload and a
 * change of chat, stays when the send fails and leaves once it is confirmed
 * (card 4fb2a2b4).
 *
 * @covers OPENQ-13
 */
test.describe("Draft of the free answer to an open question", () => {
  let topicId: string;
  let otherId: string;
  let topicName: string;
  let otherName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = "Module naming";
    otherName = "Weekly report";
    topicId = (await createTopic(request, topicName)).id;
    otherId = (await createTopic(request, otherName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    for (const id of [topicId, otherId]) if (id) await deleteTopic(request, id);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId, otherId]);
    const base = `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
    const left = await (await request.get(base)).json();
    for (const q of left.questions ?? []) await request.delete(`${base}/${q.id}`);
  });

  async function openChat(page: Page, chatPage: { messageInput: Locator }, name: string) {
    await openTopic(page, new RegExp(name));
    await chatPage.messageInput.first().waitFor({ state: "visible", timeout: 15_000 });
  }

  const pose = (request: APIRequestContext, question: string) =>
    request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
      data: { question, class: "decision", options: [{ label: "Yes" }, { label: "No" }] },
    });

  test("survives a reload and a change of chat, stays on a failed send, leaves on a confirmed one", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-13" });
    test.slow(); // three loads and two changes of chat: about 20 seconds on a free machine
    // The first send is refused; the second is stored, which closes the question.
    let calls = 0;
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      calls += 1;
      if (calls === 1) return route.fulfill({ status: 500, body: "refused" });
      // Stored as the chat route stores it: the message names its question, and that is what closes it.
      const sent = (route.request().postDataJSON() as { messages: { content: string }[] }).messages.at(-1)!.content;
      await page.request.post(`/api/test/topics/${topicId}/session-row`, { data: { role: "user", content: sent } });
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    expect((await pose(request, "How should we name the module?")).status()).toBe(201);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openChat(page, chatPage, topicName);
    const field = page.getByTestId("open-question-other");
    // The composer takes the focus once the chat has opened: a text written in that instant lands there.
    await expect(chatPage.messageInput.first()).toBeFocused();
    await field.fill("call it harbor");
    await expect(field).toHaveValue("call it harbor");

    await page.reload();
    // The pictures come before the assertion, so a build without drafts gives the "before" with the field empty.
    await shoot(page, "open-question", field, () => page.goto(`/topic/${topicId}`).then(() => {}));
    await page.setViewportSize(DESKTOP);
    // Back from the phone width: a load at this size puts the sidebar in place again.
    await page.reload();
    await expect(field).toHaveValue("call it harbor", { timeout: 15_000 });

    await openChat(page, chatPage, otherName);
    await openChat(page, chatPage, topicName);
    await expect(field).toHaveValue("call it harbor");

    await field.press("Enter");
    await expect.poll(() => calls).toBe(1);
    await expect(field).toBeEnabled({ timeout: 10_000 });
    await expect(field).toHaveValue("call it harbor");

    await field.press("Enter");
    await expect(page.getByTestId("open-question")).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("draft:field:question:")))).toEqual([]);
  });
});
