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
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openChatWork } from "./helpers/chat-work";
import { dropTabletScene, seedTabletScene, stubTabletWork, type TabletScene } from "./helpers/tablet-scene";
import IT from "../../client/src/lib/i18n-it";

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
  // The goal, the sub-agents and the files are behind one row over the field, opened by hand.
  await expect(page.getByTestId("chat-work-toggle")).toBeVisible({ timeout: 20_000 });
}

/** Every pair of things on the goal's row that share pixels. The sign of who proposed it is a letter of its text. */
const goalOverlaps = (goal: Locator) => goal.evaluate((bar) => {
  const parts = [...bar.querySelectorAll<HTMLElement>('[data-testid="goal-bar-text"], [data-testid="goal-count"], button[aria-haspopup]')]
    .map((el) => ({ name: el.dataset.testid ?? el.ariaLabel ?? "", box: el.getBoundingClientRect() })).filter((p) => p.box.width > 0);
  if (parts.length < 3) return [`only ${parts.map((p) => p.name).join(", ")} on the row`];
  return parts.flatMap((a, i) => parts.slice(i + 1).filter((b) =>
    Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 1).map((b) => `${a.name} over ${b.name}`));
});

/** The share of the pane, from its top to the field, that is above the row of its work: the conversation. */
const talkShare = (page: Page) => page.evaluate((topicId) => {
  const chat = document.querySelector(`[data-chat-topic-id="${topicId}"]`)!;
  const pane = chat.getBoundingClientRect();
  const work = document.querySelector('[data-testid="chat-work-row"]')!.getBoundingClientRect();
  const field = chat.querySelector("textarea")!.getBoundingClientRect();
  return (work.top - pane.top) / (field.top - pane.top);
}, scene.topicId);

for (const [turn, viewport] of Object.entries(TURNS)) {
  test.describe(`${turn}, with a finger`, () => {
    test.use({ hasTouch: true, isMobile: true, viewport });

    test("the conversation keeps the height, and what its work opens on has rows a finger tall", async ({ page }) => {
      await openChat(page);
      await expect.poll(() => talkShare(page)).toBeGreaterThan(0.6);
      const strip = (await openChatWork(page)).getByTestId("subagents-strip");
      await expect(strip.getByTestId("work-line")).toHaveCount(4);
      for (const row of await strip.getByTestId("subagent-row").getByRole("button").all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // Read together: the sheet is still coming up.
      const left = await strip.evaluate((el) => [...el.querySelectorAll('[data-testid="work-line"]')].map((time) => el.getBoundingClientRect().right - time.getBoundingClientRect().right));
      for (const room of left) expect(room, "no time touches the strip's edge").toBeGreaterThanOrEqual(8);
      expect(new Set(left.map(Math.round)).size, "the times line up, one line per column").toBeLessThanOrEqual(2);
    });

    test("nothing on the goal's row is drawn over something else, and its commands are a finger tall", async ({ page }) => {
      await openChat(page);
      const goal = (await openChatWork(page)).getByTestId("goal-bar");
      await expect(goal).toBeVisible();
      expect(await goalOverlaps(goal)).toEqual([]);
      await goal.getByRole("button", { name: IT["goal.menu.title"] }).tap();
      const commands = page.getByRole("menuitem");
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
    // Closing the column to read better does not bring the panel out.
    await page.getByRole("treeitem", { name: new RegExp(scene.topicName) }).first().tap();
    await expect(chat).toBeVisible();
    await page.locator("[data-sidebar] .sidebar-header button").first().tap();
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(TURNS.upright.width);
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
 * iPad is played: its name, the Home screen it was opened from, and the 10
 * points its system declares on its side. What the app does with them is real.
 *
 * @covers LAYOUT-STATUSBAR-01
 */
test.describe("under a status bar", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: TURNS.lying });

  test("an iPad on its side that declares 10 points gets its 32 back, and the foot is solid under the home indicator", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { value: true });
      Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)" });
      new MutationObserver((_, seen) => {
        if (!document.head) return;
        seen.disconnect();
        const system = document.createElement("style");
        system.textContent = "html:root { --sat: 10px; --sab: 20px; }";
        document.head.append(system);
      }).observe(document, { childList: true, subtree: true });
    });
    await openChat(page);
    const top = (selector: string) => page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().top);
    expect(await top("[data-sidebar] .sidebar-header button")).toBeGreaterThanOrEqual(32);
    expect(await top("#main-content button")).toBeGreaterThanOrEqual(32);
    const ground = page.locator(".sidebar-float-bottom > .sidebar-float-ground");
    const [first] = (await ground.evaluate((el) => getComputedStyle(el).backgroundImage)).match(/(?:rgba?|color)\([^)]*\)/)!;
    expect(first, "the first colour from the bottom lets nothing through").not.toMatch(/\/ 0?\.|, 0?\.\d+\)$/);
  });
});
