/**
 * A CHAT ON A TABLET CAN BE READ.
 *
 * From an iPad (27/12): «look at the tablet, we are in very bad shape». Lying
 * down, five lines of the answer were on screen and the goal, the sub-agents
 * and the files took the rest; upright, the file panel left the chat 354 of
 * 834, and on the goal's row the words, the count and the commands were drawn
 * over one another.
 *
 * @covers CHAT-TABLET-01
 * @covers LAYOUT-PANEL-OVER-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { dropTabletScene, seedTabletScene, stubTabletWork, type TabletScene } from "./helpers/tablet-scene";

hermetic(test);
const TURNS = { lying: { width: 1194, height: 834 }, upright: { width: 834, height: 1194 } };
let scene: TabletScene;

test.beforeAll(async ({ request }) => { scene = await seedTabletScene(request); });
test.afterAll(async ({ request }) => { await dropTabletScene(request, scene); });

async function openChat(page: Page): Promise<void> {
  await stubTabletWork(page, scene);
  await goToApp(page);
  // A file opened by the test before is still the tab in front.
  await page.getByRole("treeitem", { name: new RegExp(scene.topicName) }).first().click();
  await expect(page.getByTestId("subagents-strip")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("chat-changes-strip")).toBeVisible();
}

/** Every pair of things on the goal's row that share pixels. */
const goalOverlaps = (page: Page) => page.getByTestId("goal-bar-toggle").evaluate((toggle) => {
  const row = toggle.parentElement!;
  const parts = [...row.querySelectorAll<HTMLElement>('[data-testid="goal-by-agent"], [data-testid="goal-bar-text"], .tabular-nums, :scope > button:not([data-testid="goal-bar-toggle"])')]
    .map((el) => ({ name: el.dataset.testid ?? el.title ?? el.textContent ?? "", box: el.getBoundingClientRect() })).filter((p) => p.box.width > 0);
  return parts.flatMap((a, i) => parts.slice(i + 1).filter((b) =>
    Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 1).map((b) => `${a.name} over ${b.name}`));
});

/** The share of the pane, from its top to the field, that is above the first strip: the conversation. */
const talkShare = (page: Page) => page.evaluate((topicId) => {
  const pane = document.querySelector(`[data-chat-topic-id="${topicId}"]`)!.getBoundingClientRect();
  const goal = document.querySelector('[data-testid="goal-bar"]')!.getBoundingClientRect();
  const field = document.querySelector(`[data-chat-topic-id="${topicId}"] textarea`)!.getBoundingClientRect();
  return (goal.top - pane.top) / (field.top - pane.top);
}, scene.topicId);

for (const [turn, viewport] of Object.entries(TURNS)) {
  test.describe(`${turn}, with a finger`, () => {
    test.use({ hasTouch: true, isMobile: true, viewport });

    test("the conversation keeps more than half of the height, and the rows are still a finger tall", async ({ page }) => {
      await openChat(page);
      await expect.poll(() => talkShare(page)).toBeGreaterThan(0.6);
      for (const row of await page.getByTestId("subagent-row").getByRole("button").all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const strip = (await page.getByTestId("subagents-strip").boundingBox())!;
      const times = await page.getByTestId("subagents-strip").getByTestId("work-line").evaluateAll((all) => all.map((el) => el.getBoundingClientRect().right));
      expect(times).toHaveLength(4);
      for (const right of times) expect(strip.x + strip.width - right, "no time touches the strip's edge").toBeGreaterThanOrEqual(8);
      expect(new Set(times.map(Math.round)).size, "the times line up, one line per column").toBeLessThanOrEqual(2);
    });

    test("nothing on the goal's row is drawn over something else, and its commands open with it", async ({ page }) => {
      await openChat(page);
      expect(await goalOverlaps(page)).toEqual([]);
      await page.getByTestId("goal-bar-toggle").tap();
      const commands = page.getByTestId("goal-actions-phone").getByRole("button");
      await expect(commands.first()).toBeVisible();
      for (const box of await commands.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(44);
    });
  });
}

test.describe("upright, with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: TURNS.upright });

  test("the file panel lies over the chat instead of taking its width, and leaves when a file opens", async ({ page }) => {
    await openChat(page);
    const chat = page.locator(`[data-chat-topic-id="${scene.topicId}"]`);
    const panel = page.getByTestId("project-sidebar");
    await expect(panel).toBeHidden();
    const width = (await chat.boundingBox())!.width;
    expect(width, "the chat has all that is beside the column").toBeGreaterThan(560);
    await page.getByRole("button", { name: "File", exact: true }).first().tap();
    await expect(panel).toBeVisible();
    expect((await chat.boundingBox())!.width, "the chat keeps its width").toBe(width);
    await page.getByTestId("project-sidebar-scrim").tap({ position: { x: 500, y: 500 } });
    await expect(panel).toBeHidden();
    await page.getByRole("button", { name: "File", exact: true }).first().tap();
    await panel.getByText("README.md").tap();
    await expect(panel).toBeHidden();
    // On its side there is room for both, and the panel is as it was left there.
    await page.setViewportSize(TURNS.lying);
    await expect(panel).toBeVisible();
  });
});

test.describe("upright, with a mouse", () => {
  test.use({ viewport: TURNS.upright });

  test("the panel is the column it was", async ({ page }) => {
    await openChat(page);
    await expect(page.getByTestId("project-sidebar")).toBeVisible();
    await expect(page.getByTestId("project-sidebar-scrim")).toHaveCount(0);
  });
});

/**
 * No browser of the bench has a status bar: `env()` is 0 in all of them. The
 * variable the app draws with is set by hand, as `lib/statusBarInset` sets it;
 * when it does is in `client/src/lib/statusBarInset.test.ts`.
 *
 * @covers LAYOUT-STATUSBAR-01
 */
test.describe("under a status bar", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: TURNS.lying });

  test("the header and the tabs start below it, and no row shows under the foot", async ({ page }) => {
    await openChat(page);
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--sat", "32px");
      document.documentElement.style.setProperty("--sab", "20px");
    });
    const top = (selector: string) => page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().top);
    expect(await top("[data-sidebar] .sidebar-header button")).toBeGreaterThanOrEqual(32);
    expect(await top("#main-content button")).toBeGreaterThanOrEqual(32);
    // The bell's figure stays inside the header's row too.
    const ground = page.locator(".sidebar-float-bottom > .sidebar-float-ground");
    // The gradient starts from the bottom: its first colour, at the band, has no transparency.
    expect(await ground.evaluate((el) => getComputedStyle(el).backgroundImage)).toMatch(/^linear-gradient\(to top, (rgb\([^)/]+\)|color\(srgb [\d. ]+\)) (12px|calc)/);
  });
});
