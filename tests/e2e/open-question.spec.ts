import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { seedMessage } from "./helpers/seed-messages";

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
/** True when the element's centre is the element itself or a child: nothing (the composer) covers it. */
async function notCovered(loc: Locator): Promise<boolean> {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  });
}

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
    // Each test starts with no open question left by the one before.
    const left = await (await request.get(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`)).json();
    for (const q of left.questions ?? []) await request.delete(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions/${q.id}`);
  });

  async function openChat(page: Page, chatPage: { messageInput: Locator }) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  }

  async function seedFillers(request: APIRequestContext) {
    for (let i = 0; i < 20; i++) {
      await seedMessage(request, {
        sessionKey,
        role: i % 2 ? "assistant" : "user",
        content: `filler ${i}: a line long enough to take room in the transcript, so that twenty of them push older rows off screen`,
      });
    }
  }

  test("stays in view after 20 real messages and a reload, the click answers and clears it", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-01" });
    const sent = await stubChat(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const base = `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
    const posed = await request.post(base, {
      data: { class: "decision", question: "Which database should I use?", options: [{ label: "SQLite" }, { label: "Postgres", recommended: true }] },
    });
    expect(posed.status()).toBe(201);
    await request.post(base, { data: { class: "decision", question: "Ship today?", options: [{ label: "Yes" }, { label: "No" }] } });
    // The 20 messages come AFTER the question, straight into the session.
    await seedFillers(request);

    await openChat(page, chatPage);
    const questions = page.getByTestId("open-question");
    await expect(page.getByTestId("virtuoso-item-list").getByText("filler 19:")).toBeInViewport({ timeout: 15_000 });
    await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+2/, { timeout: 10_000 });
    await expect(questions).toHaveCount(1);
    await expect(questions.first()).toBeInViewport();

    await page.reload();
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await expect(page.getByTestId("virtuoso-item-list").getByText("filler 19:")).toBeInViewport({ timeout: 15_000 });
    await expect(questions.first()).toBeInViewport({ timeout: 10_000 });
    await expect(questions.first()).toContainText("Which database should I use?");
    await page.screenshot({ path: "test-results/open-question-1440.png" });

    const before = sent.length;
    await questions.first().getByTestId("open-question-option").filter({ hasText: "Postgres" }).click();
    await expect(page.getByTestId("questions-deck-counter")).toHaveCount(0, { timeout: 10_000 });
    expect(sent.length).toBeGreaterThan(before);
    expect(sent.at(-1)).toContain("Postgres");
  });

  test("on a phone the question card is whole and its buttons are in view", async ({ page, request, chatPage }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const posed = await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
      data: {
        class: "decision", question: "Which database should I use for the new service, given the load we expect?",
        options: [{ label: "SQLite" }, { label: "Postgres", recommended: true }],
      },
    });
    expect(posed.status()).toBe(201);
    await seedFillers(request);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question").first();
    await expect(question).toBeInViewport({ timeout: 10_000 });
    const options = question.getByTestId("open-question-option");
    await expect(options, "the recommended one first, asked second").toHaveText([/^Postgres/, "SQLite"]);
    expect((await question.boundingBox())!.height).toBeLessThan(844 / 2);
    await expect(options.first()).toBeVisible();
    await expect(options.first()).toBeInViewport();
    await expect(options.last()).toBeInViewport();
    await expect.poll(() => notCovered(options.last())).toBe(true);
    await expect.poll(() => notCovered(question.getByTestId("open-question-other").first())).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: "test-results/open-question-390-open.png" });
  });

  /** No provider answers, but the message is stored as the chat route stores it: that is what closes a question. */
  async function stubChat(page: Page): Promise<string[]> {
    const sent: string[] = [];
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postData() ?? "";
      sent.push(body);
      await page.request.post(`/api/test/topics/${topicId}/session-row`, { data: { role: "user", content: answerText(body) } });
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    return sent;
  }

  const pose = (request: APIRequestContext, question: string, options: { label: string }[] = [{ label: "Yes" }, { label: "No" }]) =>
    request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, { data: { class: "decision", question, options } });

  /** @covers OPENQ-02 */
  test("a free answer in the Other field reaches the agent and clears the question", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-02" });
    const sent = await stubChat(page);
    expect((await pose(request, "How should we name the module?")).status()).toBe(201);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question").first();
    await expect(question).toBeVisible({ timeout: 10_000 });
    await question.getByTestId("open-question-other").fill("call it harbor");
    await question.getByTestId("open-question-other").press("Enter");
    await expect(page.getByTestId("open-question")).toHaveCount(0, { timeout: 10_000 });
    expect(sent.at(-1)).toContain("call it harbor");
    await page.setViewportSize({ width: 390, height: 844 });
  });

  /** The chat body carries the messages list: the answer is the last user text in it. */
  const answerText = (body: string): string => {
    try {
      const messages = JSON.parse(body)?.messages as { content: string }[] | undefined;
      return messages?.at(-1)?.content ?? body;
    } catch {
      return body;
    }
  };

  /** @covers OPENQ-07 */
  test("after the click the sidebar preview reads question and choice, not the raw answer text", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-07" });
    const sent = await stubChat(page);
    expect((await pose(request, "Ship it today?")).status()).toBe(201);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toHaveCount(1, { timeout: 10_000 });
    await question.getByTestId("open-question-option").filter({ hasText: "Yes" }).click();
    await expect(question).toHaveCount(0, { timeout: 2_000 });
    expect(sent).toHaveLength(1);
    await page.reload();
    await page.keyboard.press("Escape");
    const row = page.getByRole("treeitem", { name: new RegExp(topicName) }).first();
    // Just answered and read: nothing new to tell, so its row is its name alone (two lines only for a
    // question, news or an error). Never the raw answer, and the words are read in the search below.
    await expect(row).toContainText(topicName, { timeout: 10_000 });
    await expect(row).not.toContainText("Answer to open question");
    // The search of the palette reads the same row the same way.
    await page.keyboard.press("Meta+k");
    const palette = page.getByTestId("command-palette");
    await expect(palette.getByRole("combobox").or(palette.locator("input")).first()).toBeFocused();
    await page.keyboard.type("Ship it today");
    await expect(palette).toContainText("Ship it today? → Yes", { timeout: 10_000 });
    await expect(palette).not.toContainText("Answer to open question");
    await page.keyboard.press("Escape");
    await row.screenshot({ path: "test-results/open-question-sidebar-preview.png" });
  });

  /** @covers OPENQ-03 */
  test("composer messages leave the question open; the strip answer cites it", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-03" });
    const sent = await stubChat(page);
    expect((await pose(request, "Ship it today?")).status()).toBe(201);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toHaveCount(1, { timeout: 10_000 });
    for (const text of ["first note", "second note"]) {
      await chatPage.messageInput.fill(text);
      await chatPage.messageInput.press("Enter");
    }
    await expect.poll(() => sent.length).toBeGreaterThanOrEqual(2);
    await expect(question).toHaveCount(1);
    await question.getByTestId("open-question-option").filter({ hasText: "Yes" }).click();
    await expect(question).toHaveCount(0, { timeout: 10_000 });
    expect(sent.at(-1)).toContain("Ship it today?");
    expect(sent.at(-1)).toMatch(/domanda aperta|open question/);
  });

  /** @covers OPENQ-03 */
  test("with the agent mid-turn, two normal messages leave the question open and the strip answer closes it", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-03" });
    // The first chat request is held open: the turn stays in progress.
    let calls = 0;
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      calls += 1;
      if (calls === 1) return;
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    expect((await pose(request, "Keep the old API?")).status()).toBe(201);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toHaveCount(1, { timeout: 10_000 });
    for (const text of ["working note one", "working note two", "working note three"]) {
      await chatPage.messageInput.fill(text);
      await chatPage.messageInput.press("Enter");
    }
    await expect.poll(() => calls).toBeGreaterThanOrEqual(1);
    await expect(question).toHaveCount(1);
    await expect(question).toBeInViewport();
    await question.getByTestId("open-question-option").filter({ hasText: "Yes" }).click();
    await expect(question).toHaveCount(0, { timeout: 10_000 });
  });

  /** @covers OPENQ-09 */
  test("an answered question stays closed after a reload while the turn it started is still running", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-09" });
    // The server stores the answer, and the reply never ends.
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await page.request.post(`/api/test/topics/${topicId}/session-row`, { data: { role: "user", content: answerText(route.request().postData() ?? "") } });
    });
    expect((await pose(request, "What on the 29th?")).status()).toBe(201);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toHaveCount(1, { timeout: 10_000 });
    await question.getByTestId("open-question-other").fill("let me see the programme");
    await question.getByTestId("open-question-other").press("Enter");
    await expect(question).toHaveCount(0, { timeout: 10_000 });
    await page.reload();
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await expect.poll(async () => (await (await request.get(`/api/topics/${topicId}/open-questions`)).json()).questions.length).toBe(0);
    await expect(question).toHaveCount(0);
  });

  /** @covers OPENQ-04 */
  for (const width of [390, 1440]) {
    test(`ten questions are one card with a counter at ${width}`, async ({ page, request, chatPage }) => {
      test.info().annotations.push({ type: "spec", description: "OPENQ-04" });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (let i = 0; i < 10; i++) expect((await pose(request, `Question number ${i}?`)).status()).toBe(201);
      await openChat(page, chatPage);
      await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+10/, { timeout: 10_000 });
      await expect(page.getByTestId("open-question")).toHaveCount(1);
      expect((await page.getByTestId("questions-deck").boundingBox())!.height).toBeLessThan((width === 390 ? 844 : 900) / 2);
      await expect.poll(() => notCovered(page.getByTestId("open-question").first())).toBe(true);
      await page.screenshot({ path: `test-results/open-question-${width}-ten.png` });
    });
  }

  /** @covers OPENQ-05 */
  test("the bell lists the question with its chat and answering there empties the chat strip", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-05" });
    const sent = await stubChat(page);
    expect((await pose(request, "Which region?", [{ label: "EU" }, { label: "US" }])).status()).toBe(201);
    await openChat(page, chatPage);
    await expect(page.getByTestId("open-question")).toHaveCount(1, { timeout: 10_000 });
    await page.getByTestId("inbox-button").click();
    const row = page.getByTestId("inbox-panel").locator('[data-open-question]');
    await expect(row).toHaveCount(1, { timeout: 10_000 });
    await expect(row.getByTestId("bell-open-question-chat")).toContainText(topicName);
    await page.screenshot({ path: "test-results/open-question-hub.png" });
    // One line until the person answers: the choices open under it.
    await expect(row.getByTestId("open-question-option")).toHaveCount(0);
    await row.getByTestId("bell-answer").click();
    await row.getByTestId("open-question-option").filter({ hasText: "EU" }).click();
    await expect(row).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId("open-question")).toHaveCount(0);
    expect(sent.at(-1)).toContain("EU");
  });

  /** @covers OPENQ-08 */
  test("a withdrawal that beats the chat's first read leaves the strip empty without a reload", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-08" });
    await page.setViewportSize({ width: 1440, height: 900 });
    const base = `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
    const posed = await request.post(base, { data: { class: "decision", question: "Which road should I take?", options: [{ label: "A" }, { label: "B" }] } });
    expect(posed.status()).toBe(201);
    const { id } = (await posed.json()).question as { id: string };

    // The chat's first read is held on the wire with the list as it was before
    // the withdrawal (card 553cbd7d): it answers only after the empty frame.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let readStarted!: () => void;
    const started = new Promise<void>((r) => { readStarted = r; });
    await page.route(new RegExp(`/api/topics/${topicId}/open-questions$`), async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const stale = await route.fetch();
      const body = await stale.text();
      readStarted();
      await gate;
      await route.fulfill({ status: stale.status(), headers: stale.headers(), body });
    });

    await openChat(page, chatPage);
    await started;
    const withdrawn = await request.delete(`${base}/${id}`);
    expect(withdrawn.ok()).toBe(true);
    // Let the empty frame reach the page, then the stale read.
    await expect.poll(async () => (await (await request.get(`/api/topics/${topicId}/open-questions`)).json()).questions?.length ?? 0).toBe(0);
    await nextFrames(page);
    const lateRead = page.waitForResponse((r) => r.url().endsWith(`/api/topics/${topicId}/open-questions`) && r.request().method() === "GET");
    release();
    await lateRead;

    await expect(page.getByTestId("open-question")).toHaveCount(0, { timeout: 10_000 });
    // And it stays empty: the late read must not pin it again.
    await nextFrames(page);
    await expect(page.getByTestId("open-question")).toHaveCount(0);
    await expect(page.getByTestId("questions-deck-counter")).toHaveCount(0);
  });
});

/** Two paint frames: whatever the page was handed has been rendered. */
const nextFrames = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
