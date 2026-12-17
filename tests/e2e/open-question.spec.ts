import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * A non-blocking question pinned above the chat (card 468346c5).
 *
 * The agent poses it through the session route its `ask_open_question` tool
 * calls. It must still be there after 20 more messages and a reload, and one
 * click on an option must deliver the answer as a chat message and clear it.
 *
 * @covers OPENQ-01
 */
test.describe("Open question pinned in chat", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = `openq-${Date.now()}`;
    const t = await createTopic(request, topicName);
    topicId = t.id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  async function openChat(page: Page, chatPage: { messageInput: Locator }) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  }

  test("stays after 20 messages and a reload, the click answers and clears it", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-01" });
    const sent: string[] = [];
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      sent.push(String(route.request().postDataJSON()?.message ?? route.request().postData() ?? ""));
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    await openChat(page, chatPage);

    const posed = await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
      data: {
        question: "Which database should I use?",
        options: [{ label: "SQLite" }, { label: "Postgres", recommended: true }],
      },
    });
    expect(posed.status()).toBe(201);
    await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
      data: { question: "Ship today?", options: [{ label: "Yes" }, { label: "No" }] },
    });

    const questions = page.getByTestId("open-question");
    await expect(questions).toHaveCount(2, { timeout: 10_000 });

    for (let i = 0; i < 20; i++) {
      await chatPage.messageInput.fill(`filler ${i}`);
      await chatPage.messageInput.press("Enter");
    }
    await expect(questions).toHaveCount(2);

    await page.reload();
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await expect(questions).toHaveCount(2, { timeout: 10_000 });
    await expect(questions.first()).toContainText("Which database should I use?");

    const before = sent.length;
    await questions.first().getByTestId("open-question-option").filter({ hasText: "Postgres" }).click();
    await expect(questions).toHaveCount(1, { timeout: 10_000 });
    expect(sent.length).toBeGreaterThan(before);
    expect(sent.at(-1)).toContain("Postgres");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(questions.first()).toBeVisible();
    await page.screenshot({ path: "test-results/open-question-390.png" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: "test-results/open-question-1440.png" });
  });
});
