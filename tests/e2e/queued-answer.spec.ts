import { expect, type Locator } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * The answer to an open question waits in the queue like any message, and it
 * showed the raw words meant for the agent there (23/12), while the thread
 * already read «question → answer». Same line in every state now.
 *
 * @covers OPENQ-07
 */
test.describe("An answer in the queue", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeEach(async ({ request }) => {
    topicName = `queued-answer-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
    // Two exchanges: a stop on the first question ever would wipe the chat.
    for (const [role, content] of [["user", "first"], ["assistant", "done"], ["user", "second"], ["assistant", "done again"]] as const) {
      await seedMessage(request, { sessionKey, role, content });
    }
    await resetPaneStore(request, [topicId]);
  });

  test.afterEach(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  for (const width of [375, 1280]) {
    test(`an answer reads the same waiting, corrected, sent and reloaded at ${width}`, async ({ page, request, chatPage }) => {
      // A whole life of a message: the queue, an edit, a send and a reload.
      test.setTimeout(90_000);
      test.info().annotations.push({ type: "spec", description: "OPENQ-07" });
      await page.setViewportSize({ width, height: 800 });
      const question = "The export now takes about four minutes on the largest workspace because every attachment is read again: should I keep the «full» export as it is, add a faster one without attachments, or replace it with a nightly job?";
      expect(question.length).toBeGreaterThan(200);
      const base = `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
      expect((await request.post(base, { data: { class: "decision", question, options: [{ label: "Keep it" }, { label: "Faster one" }] } })).status()).toBe(201);
      // The first turn hangs until the queue is sent; what follows is stored, as the server does.
      const sent: string[] = [];
      let release = () => {};
      const held = new Promise<void>((r) => { release = r; });
      await page.route("**/api/chat", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = route.request().postDataJSON() as { messages?: { content?: string }[] };
        const content = body?.messages?.at(-1)?.content ?? "";
        sent.push(content);
        if (sent.length === 1) await held;
        await seedMessage(request, { sessionKey, role: "user", content });
        await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" }).catch(() => {});
      });
      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(topicName));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
      await chatPage.messageInput.fill("start the long job");
      await chatPage.messageInput.press("Enter");
      await expect(chatPage.streamingIndicator).toBeVisible({ timeout: 15_000 });

      const card = page.getByTestId("open-question");
      await card.getByTestId("open-question-other").fill("the faster one");
      await card.getByTestId("open-question-other").press("Enter");
      const bubble = page.getByTestId("queued-bubble").filter({ has: page.getByTestId("open-question-answer-line") });
      await expect(bubble).toHaveCount(1, { timeout: 10_000 });
      await expect(bubble).not.toContainText(/Answer to open question|[0-9a-f]{8}/);

      // The question gives way: two lines, whole on a tap.
      const asked = bubble.getByTestId("question-answer-question");
      await expect(asked.locator("summary")).toHaveAttribute("title", question);
      const lineHeight = await asked.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
      expect((await asked.boundingBox())!.height).toBeLessThanOrEqual(lineHeight * 2 + 1);
      await asked.click();
      await expect(asked).toHaveAttribute("open", "");
      expect(await asked.locator("span").evaluate((el) => el.scrollHeight - el.clientHeight), "the whole question").toBeLessThanOrEqual(1);
      await asked.click();
      await expect(asked).not.toHaveAttribute("open", "");

      // Only the answer is a field; it may span lines, and none is cut.
      const width0 = (await bubble.boundingBox())!.width;
      await bubble.getByTestId("queued-bubble-edit").click();
      const input = bubble.getByTestId("queued-bubble-input");
      await expect(input).toHaveValue("the faster one");
      expect(Math.abs((await bubble.boundingBox())!.width - width0), "the bubble keeps its width").toBeLessThanOrEqual(1);
      await input.fill("the faster one\nand keep the full export for the archive");
      await input.press("Enter");
      const answer = "the faster one\nand keep the full export for the archive";
      await expect(bubble.getByTestId("question-answer-value")).toHaveText(answer, { useInnerText: true });
      const shape = async (scope: Locator) => {
        const line = scope.getByTestId("open-question-answer-line");
        // Behind the curtain of a list being placed the text has no lines yet.
        await expect(page.getByTestId("chat-skeleton")).toHaveCount(0);
        await expect(line).toHaveText(/\?\s*\n/, { useInnerText: true });
        return line.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), text: (el as HTMLElement).innerText };
        });
      };
      const waiting = await shape(bubble);

      // Released only after the click: a turn that ends first sends the queue by itself.
      await page.getByTestId("queue-send-now").click();
      release();
      await expect(page.getByTestId("queued-bubble")).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(() => sent.at(-1) ?? "").toMatch(/^Answer to open question [0-9a-f]{8} «/);
      expect(sent.at(-1)!.endsWith(`: ${answer}`), "the agent still gets the lead, written back around the answer").toBe(true);
      const row = page.getByTestId("chat-message").filter({ has: page.getByTestId("open-question-answer-line") }).last();
      const stored = await shape(row);
      expect(stored.text).toBe(waiting.text);
      expect(Math.abs(stored.h - waiting.h), "no jump from waiting to sent").toBeLessThanOrEqual(1);
      expect(Math.abs(stored.w - waiting.w)).toBeLessThanOrEqual(1);

      await page.reload();
      await expect(row).toBeVisible({ timeout: 15_000 });
      const reloaded = await shape(row);
      expect(reloaded.text).toBe(waiting.text);
      expect(Math.abs(reloaded.h - waiting.h)).toBeLessThanOrEqual(1);
    });
  }

  test("the arrow shows only between a question and an answer on the same line", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "OPENQ-07" });
    await seedMessage(request, { sessionKey, role: "user", content: "Answer to open question 60b8b805 «Ship it today?»: Yes" });
    await seedMessage(request, { sessionKey, role: "user", content: `Answer to open question 60b8b806 «${"A question long enough to take the whole line and more. ".repeat(4)}»: the second one` });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    const lines = page.getByTestId("chat-message").getByTestId("open-question-answer-line");
    await expect(lines).toHaveCount(2);
    await expect(page.getByTestId("chat-skeleton")).toHaveCount(0);
    const read = (line: Locator) => line.evaluate((el) => {
      const box = (id: string) => el.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
      const [q, arrow, value] = [box("question-answer-question"), box("question-answer-arrow"), box("question-answer-value")];
      return { sameLine: value.top < q.bottom - 2, arrowShown: arrow.left >= q.left, arrowBetween: arrow.left >= q.right && arrow.right <= value.left, alignedUnder: Math.abs(value.left - q.left) <= 1 };
    });
    expect(await read(lines.nth(0))).toEqual({ sameLine: true, arrowShown: true, arrowBetween: true, alignedUnder: false });
    expect(await read(lines.nth(1))).toEqual({ sameLine: false, arrowShown: false, arrowBetween: false, alignedUnder: true });
  });
});
