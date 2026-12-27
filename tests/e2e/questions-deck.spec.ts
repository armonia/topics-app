import { expect, type Locator } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { seedMessage } from "./helpers/seed-messages";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

/**
 * One deck of questions above the composer (card 7843a323): three open
 * questions and one ask that stops the agent share it, the blocking one in
 * front, a single card whole.
 *
 * @covers OPENQ-04
 * @covers OPENQ-06
 */
test.describe("Questions deck", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = `deck-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
    const left = await (await request.get(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`)).json();
    for (const q of left.questions ?? []) await request.delete(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions/${q.id}`);
  });

  async function fitsInHalfScreen(deck: Locator, width: number, height: number) {
    const box = (await deck.boundingBox())!;
    expect(box.height).toBeLessThan(height / 2);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }

  for (const [width, height] of [[1440, 900], [375, 812]] as const) {
    test(`blocking ask on top of three open questions at ${width}`, async ({ page, request, chatPage }) => {
      await page.setViewportSize({ width, height });
      for (const q of ["Name of the module?", "Keep the old API?", "Which region?"]) {
        const res = await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
          data: { class: "decision", question: q, options: [{ label: "Yes" }, { label: "No" }] },
        });
        expect(res.status()).toBe(201);
      }
      const question = "Which database should I use?";
      const options = [{ label: "SQLite" }, { label: "Postgres" }];
      await seedMessage(request, { sessionKey, role: "user", content: "help me decide" });
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "I need a choice:",
        toolCalls: [{
          id: `deck-ask-${width}`,
          name: "mcp__topics__ask_user_question",
          args: { questions: [{ class: "decision", question, header: "DB", options }] },
          status: "waiting_for_input",
          startedAt: Date.now() - 4_000,
          userInputSchema: { kind: "questions", questions: [{ class: "decision", question, header: "DB", options, multiSelect: false }] },
        }],
      });

      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(topicName));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

      const deck = page.getByTestId("questions-deck");
      await expect(page.getByTestId("deck-blocking-ask")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+4/);
      // One card whole: the open ones are not drawn, only their edges.
      await expect(page.getByTestId("open-question")).toHaveCount(0);
      await expect(page.getByTestId("questions-deck-edge")).toHaveCount(2);
      await fitsInHalfScreen(deck, width, height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: `test-results/questions-deck-${width}.png` });

      // Answer the blocking ask: the next card comes up.
      await page.getByTestId("deck-blocking-ask").getByText("Postgres").first().click();
      await page.getByTestId("deck-blocking-ask").getByTestId("ask-submit").click();
      await expect(page.getByTestId("open-question")).toHaveCount(1, { timeout: 15_000 });
      await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+3/);
      await fitsInHalfScreen(deck, width, height);

      // Arrows move through the deck without answering.
      await page.getByTestId("questions-deck-next").click();
      await expect(page.getByTestId("questions-deck-counter")).toHaveText(/2\D+3/);
    });
  }
});
