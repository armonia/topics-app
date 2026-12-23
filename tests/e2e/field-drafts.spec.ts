import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * A half-written free answer to an open question survives a reload and a chat
 * switch, stays when the send fails, is the same in the bell, and leaves no
 * trace once the server has closed the question.
 *
 * @covers CHAT-DRAFT-01
 */
test.describe("Field drafts", () => {
  const names = { asked: "", other: "" };
  let topicId: string;
  let otherId: string;
  let sessionKey: string;

  const questions = () => `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
  const storedDrafts = (page: Page) =>
    page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("draft:field:question:")));

  test.beforeAll(async ({ request }) => {
    names.asked = `drafts-asked-${Date.now()}`;
    names.other = `drafts-other-${Date.now()}`;
    topicId = (await createTopic(request, names.asked)).id;
    otherId = (await createTopic(request, names.other)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    for (const id of [topicId, otherId]) if (id) await deleteTopic(request, id);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId, otherId]);
    const left = await (await request.get(questions())).json();
    for (const q of left.questions ?? []) await request.delete(`${questions()}/${q.id}`);
  });

  async function ask(request: APIRequestContext, question: string): Promise<string> {
    const posed = await request.post(questions(), { data: { question, options: [{ label: "Yes" }, { label: "No" }] } });
    expect(posed.status()).toBe(201);
    return (await posed.json()).question.id;
  }

  async function openChat(page: Page, messageInput: Locator): Promise<Locator> {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(names.asked));
    await messageInput.waitFor({ state: "visible", timeout: 15_000 });
    const field = page.getByTestId("open-question-other").first();
    await expect(field).toBeVisible({ timeout: 10_000 });
    return field;
  }

  test("a half answer survives a reload and a chat switch, shows in the bell, and goes once sent", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-DRAFT-01" });
    // No provider answers, but the message is stored as the chat route stores it: that closes the question.
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const messages = JSON.parse(route.request().postData() ?? "{}").messages as { content: string }[];
      await page.request.post(`/api/test/topics/${topicId}/session-row`, { data: { role: "user", content: messages.at(-1)!.content } });
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    await ask(request, "How should we name the module?");
    const field = await openChat(page, chatPage.messageInput);
    await field.fill("call it har");

    await page.reload();
    await expect(field).toHaveValue("call it har", { timeout: 15_000 });

    await openTopic(page, new RegExp(names.other));
    await expect(page.getByTestId("open-question").filter({ visible: true })).toHaveCount(0, { timeout: 10_000 });
    await openTopic(page, new RegExp(names.asked));
    await expect(field).toHaveValue("call it har", { timeout: 10_000 });

    // The same question in the bell shows the same text, and follows what is typed there.
    await page.getByTestId("inbox-button").click();
    const inBell = page.getByTestId("open-question-other").last();
    await expect(page.getByTestId("open-question-other")).toHaveCount(2, { timeout: 10_000 });
    await expect(inBell).toHaveValue("call it har");
    await inBell.fill("call it harbor");
    await expect(field).toHaveValue("call it harbor");
    await page.keyboard.press("Escape");

    await field.press("Enter");
    await expect(page.getByTestId("open-question")).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => storedDrafts(page)).toEqual([]);
  });

  test("a refused send keeps the text; a withdrawn question leaves no draft", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-DRAFT-01" });
    let refused = 0;
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      refused++;
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
    });
    const id = await ask(request, "Which port?");
    const field = await openChat(page, chatPage.messageInput);
    await field.fill("the second one");
    await field.press("Enter");
    await expect.poll(() => refused).toBeGreaterThan(0);
    await expect(field).toBeEnabled({ timeout: 10_000 });
    await expect(field).toHaveValue("the second one");
    await page.reload();
    await expect(field).toHaveValue("the second one", { timeout: 15_000 });

    expect((await request.delete(`${questions()}/${id}`)).ok()).toBe(true);
    await expect(page.getByTestId("open-question")).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => storedDrafts(page)).toEqual([]);
  });
});
