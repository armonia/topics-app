/**
 * The line of the measures stays inside its box. Seen on the live release of
 * 29/12: «3 min · 141.2k · <0,01% 25/12 07:05» was 220 to 240px in a box of 192.
 * The figures are those of that card, on every card of the scene.
 *
 * With the group on the right in one piece again (`shrink-0`, Card.tsx) every
 * width with narrow columns is red.
 *
 * @covers KANBAN-CARD-MEASURE-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";
import { stubQuotaRate } from "./helpers/quota-rate";
import { wholeAnswer } from "./helpers/whole-answer";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

let scene: BoardScene;
test.beforeAll(async ({ request }) => { scene = await seedBoardScene(request, "card-measure"); });
test.afterAll(async ({ request }) => { await scene.dispose(request); });

const MINUTE = 60_000;
/** The live card's, and a longer one: hours of work, millions of tokens. */
const WORK = [
  { agentMs: 3 * MINUTE, agentTokens: 141_200 },
  { agentMs: 754 * MINUTE, agentTokens: 12_400_000 },
];

test("the figures and a whole date stay in the box", async ({ page }) => {
  await stubQuotaRate(page);
  await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
    const res = await wholeAnswer(route);
    const body = (await res.json()) as { tasks: Record<string, unknown>[] };
    const tasks = body.tasks.map((t, i) => ({ ...t, model: "claude-haiku-5-5", agentCacheReadTokens: 0, agentCostCents: 1, updatedAt: "2026-12-25T07:05:00.000Z", ...WORK[i % 2] }));
    await route.fulfill({ json: { ...body, tasks } });
  });
  for (const [width, height] of [[1440, 900], [1280, 800], [834, 1194], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await openSceneBoard(page, "all");
    const lines = page.getByTestId("card-measure");
    await expect(lines.filter({ hasText: "141.2k" }).filter({ hasText: /25\/12/ }).filter({ hasText: "%" }).first(), `${width}: the live card's figures`).toBeAttached();
    expect(await lines.count(), `${width}: cards with measures`).toBeGreaterThanOrEqual(4);
    const out = await lines.evaluateAll((els) => els.filter((el) => (el as HTMLElement).offsetWidth > 0).flatMap((el) => {
      const box = el.getBoundingClientRect();
      const past = Math.max(0, ...Array.from(el.querySelectorAll("*")).map((c) => c.getBoundingClientRect().right - box.right));
      return el.scrollWidth > el.clientWidth || past > 0.5 ? [{ text: el.textContent, box: el.clientWidth, content: el.scrollWidth, past }] : [];
    }));
    expect(out, `${width}: measures out of their box`).toEqual([]);
    if (width === 1280) await lines.first().locator("xpath=ancestor::*[@data-task-card][1]").screenshot({ path: test.info().outputPath("card-measure.png") });
  }
});
