/**
 * A CARD ASKS AND ITS AGENT GOES ON, from end to end: a dispatched agent calls `ask_open_question` in the middle of its
 * turn, the person answers on the card, the turn is not cut, and the next one starts with the answer. Then the bell, the
 * board and `/api/needs-you` say one number.
 *
 * @covers KANBAN-ASK-WORKING-01, HOLD-31
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { startAskingAgent, type AskedQuestion, type AskingAgent } from "./helpers/asking-agent";
import { openSceneBoard } from "./helpers/board-scene";
import { forgetHubItems } from "./helpers/forget-hub-items";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 330_000 });

const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 834, height: 1112, touch: true },
  { width: 1440, height: 900, touch: false },
] as const;

const COLORS = [{ label: "Blu notte" }, { label: "Grigio caldo", description: "come il sito", recommended: true }];
const BACKGROUND: AskedQuestion = { question: "Quale sfondo tengo per il tema scuro?", class: "visual", options: COLORS };
const TEXT: AskedQuestion = { question: "Quale colore tengo per il testo?", class: "visual", options: COLORS };

let agent: AskingAgent | null = null;
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterEach(async () => { await agent?.dispose(); agent = null; });

const column = (page: Page) => page.getByTestId("kanban-column-in_progress").filter({ visible: true });
const yours = (page: Page) => column(page).getByTestId("working-yours");
const card = (page: Page) => column(page).locator(`[data-task-card="${agent!.id}"]`);
const answers = (page: Page) => card(page).getByTestId("review-answers").getByRole("button");
const owed = async () => (await agent!.read()).task.owedAnswers?.map((a) => a.answer);

for (const size of SIZES) {
  test(`at ${size.width}: asked at work, answered there, received at the next turn`, async ({ browser, request }) => {
    agent = await startAskingAgent(request, "Colori del tema scuro", [BACKGROUND, TEXT]);
    const context = await browser.newContext({
      viewport: { width: size.width, height: size.height }, hasTouch: size.touch,
      ...(size.touch && browser.browserType().name() !== "firefox" ? { isMobile: true } : {}), locale: "it-IT", reducedMotion: "reduce",
    });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      await column(page).scrollIntoViewIfNeeded();
      await expect(card(page)).toBeVisible();
      await expect(column(page).getByTestId("working-sections"), "nothing asked: one list").toHaveCount(0);

      // The agent asks: the card goes on top with its answers, and says that it goes on.
      await agent.goOn();
      await agent.goOn();
      await expect(yours(page).locator(`[data-task-card="${agent.id}"]`)).toBeVisible({ timeout: 20_000 });
      await expect(yours(page).getByTestId("working-yours-count")).toHaveText("1");
      await expect(card(page).getByTestId("review-ask")).toHaveText(BACKGROUND.question);
      await expect(answers(page)).toHaveText([/^Grigio caldo/, "Blu notte", "Altro"]);
      await expect(card(page).getByTestId("card-agent-now")).toHaveText("Intanto l'agente continua");
      await expect(column(page).getByTestId("working-moving").locator(`[data-task-card="${agent.quiet}"]`)).toBeVisible();

      // A second question: two things to answer, on one card, asked in the same place and sent together.
      await agent.goOn();
      await expect(yours(page).getByTestId("working-yours-count")).toHaveText("2", { timeout: 20_000 });
      await card(page).getByRole("button", { name: /^Blu notte( · consigliata)?$/ }).click();
      await expect(card(page).getByTestId("review-ask")).toContainText(TEXT.question);
      expect((await agent.read()).task.openQuestions, "nothing leaves after the first").toHaveLength(2);
      const rounds = agent.rounds();
      await answers(page).first().click();
      await expect(card(page).getByTestId("review-said")).toHaveText("2 risposte date, l'agente legge a fine turno");
      // Read again until the card, which shrinks when its answers leave, has settled.
      await expect.poll(() => card(page).getByTestId("review-said").evaluate((el) => {
        const [said, next] = [...el.children].map((c) => c.getBoundingClientRect());
        const change = el.parentElement!.querySelector("[data-testid=review-change]")?.getBoundingClientRect();
        const cut = [...el.children].some((c) => c.scrollWidth > c.clientWidth + 1 && getComputedStyle(c).display !== "inline");
        return { cut, apart: !change || Math.max(said!.right, next!.right) <= change.left + 1 };
      }), { message: "what was said is read whole, beside its button", timeout: 5_000 }).toEqual({ cut: false, apart: true });
      await expect.poll(owed).toEqual(["Blu notte", "Grigio caldo"]);
      const during = await agent.read();
      expect([during.task.status, during.task.dispatchState, agent.rounds()], "the turn goes on, not cut and not restarted").toEqual(["in_progress", "working", rounds]);
      expect(during.comments.filter((c) => c.author === "user").map((c) => c.content)).toEqual([`${BACKGROUND.question} → Blu notte\n${TEXT.question} → Grigio caldo`]);

      // The card goes back among the ones that go on, and says the answers are still to be read, reload included.
      await expect(column(page).getByTestId("working-sections")).toHaveCount(0, { timeout: 15_000 });
      if (size.touch) {
        // Longer than the rest that opens a preview under a mouse.
        await expect(page.getByTestId("task-session-peek").waitFor({ timeout: 1_200 }), "no preview opens by itself under the finger").rejects.toThrow();
      }
      await openSceneBoard(page, "all");
      await expect(card(page).getByTestId("card-owed-answers")).toHaveText("Hai dato 2 risposte. L'agente legge a fine turno.");

      // The turn ends: the next one starts with both answers, and the card stops saying it.
      await agent.goOn();
      await expect.poll(() => agent!.heard(), { timeout: 30_000 }).toContain(`«${BACKGROUND.question}»: Blu notte`);
      expect(agent.heard()).toContain(`«${TEXT.question}»: Grigio caldo`);
      await expect(card(page).getByTestId("card-owed-answers")).toHaveCount(0, { timeout: 20_000 });
      expect(await owed()).toBeUndefined();
      await expect(page.getByTestId("task-detail-drawer"), "the card's page stays closed").toHaveCount(0);
    } finally { await context.close(); }
  });
}

test("«Change» replaces the answer the agent has not received: it hears only the last one", async ({ page, request }) => {
  agent = await startAskingAgent(request, "Colori del tema scuro", [BACKGROUND]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await agent.goOn();
  await agent.goOn();
  await card(page).getByRole("button", { name: /^Blu notte( · consigliata)?$/ }).click();
  await expect.poll(owed).toEqual(["Blu notte"]);
  await card(page).getByTestId("review-change").click();
  await answers(page).first().click();
  await expect.poll(owed).toEqual(["Grigio caldo"]);
  const said = (await agent.read()).comments.filter((c) => c.author === "user").map((c) => c.content);
  expect(said, "the thread keeps both").toEqual([`${BACKGROUND.question} → Blu notte`, `${BACKGROUND.question} → ~~Blu notte~~ Grigio caldo`]);
  await agent.goOn();
  await expect.poll(() => agent!.heard(), { timeout: 30_000 }).toContain(`«${BACKGROUND.question}»: Grigio caldo`);
  expect(agent.heard()).not.toContain(`«${BACKGROUND.question}»: Blu notte`);
  await expect.poll(owed).toBeUndefined();
});

test("a question withdrawn while it is answered takes nothing", async ({ page, request }) => {
  agent = await startAskingAgent(request, "Colori del tema scuro", [{ ...BACKGROUND, question: "Pubblico adesso i colori nuovi?", class: "public" }]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await agent.goOn();
  await agent.goOn();
  // About the public: it leaves after five seconds, and in those the agent changes its mind.
  await answers(page).first().click();
  await expect(card(page).getByTestId("review-undo")).toBeVisible();
  await agent.withdraw();
  await expect(card(page).getByTestId("review-undo")).toHaveCount(0, { timeout: 4_000 });
  await expect(answers(page)).toHaveCount(0);
  const after = await agent.read();
  expect(after.task.owedAnswers).toBeUndefined();
  expect(after.comments.filter((c) => c.author === "user")).toEqual([]);
});

test("the board counts the cards that wait, the bell the one only the person can answer, the one list every question; and the bell answers the card", async ({ page, request }) => {
  // What a spec before this one left waiting is in the list too. Asked first: forgetting waits for the server's live
  // reader to drop the fake hub, a whole reading interval, and with nothing of the hub's listed there is nothing to do.
  const waiting = (await (await request.get("/api/needs-you")).json()) as { source: string }[];
  if (waiting.some((row) => row.source === "entry")) await forgetHubItems();
  agent = await startAskingAgent(request, "Colori del tema scuro", [BACKGROUND, TEXT]);
  for (let i = 0; i < 3; i++) await agent.goOn();
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  // One number of cards, on the bell and on the Board button (ATTN-16); the list says every thing asked.
  const saysEverywhere = async (cards: number, things: number) => {
    await expect(page.getByTestId("inbox-button").locator("[data-notification-count]")).toHaveAttribute("data-notification-count", String(cards), { timeout: 20_000 });
    await expect(page.getByTestId("board-count-review")).toHaveAttribute("data-notification-count", String(cards));
    expect((await (await request.get("/api/needs-you")).json()) as unknown[]).toHaveLength(things);
  };
  // Two questions of one card, and a finished one: that one asks nothing, so it is in no number.
  await saysEverywhere(1, 3);
  await expect(yours(page).getByTestId("working-yours-count")).toHaveText("2");

  await page.getByTestId("inbox-button").click();
  const row = page.getByTestId("inbox-panel").locator("[data-open-question]").filter({ hasText: BACKGROUND.question });
  await expect(row).toContainText("Colori del tema scuro");
  await row.getByTestId("bell-answer").click();
  expect(await row.getByText(BACKGROUND.question, { exact: true }).first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), "the question is read whole").toBe(true);
  // One look for the recommended answer: first and green, here as on the card (asked second).
  const inBell = row.getByTestId("open-question-option");
  await expect(inBell).toHaveText([/^Grigio caldo/, "Blu notte"]);
  const fill = (el: Element) => getComputedStyle(el).backgroundColor;
  expect(await inBell.first().evaluate(fill)).toBe(await answers(page).first().evaluate(fill));
  await row.getByRole("button", { name: /Blu notte/ }).click();
  await expect.poll(owed).toEqual(["Blu notte"]);
  await page.keyboard.press("Escape");
  await saysEverywhere(1, 2);
});
