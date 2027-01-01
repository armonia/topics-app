/**
 * board-goal-card.spec.ts: an open goal of the Plan is one card of the board
 * (card 913d0259). The linked cards go inside it but the one that waits for the
 * person; the panel groups them by area, renames and deletes the goal.
 *
 * @covers KANBAN-GOAL-CARD-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { basename } from "path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { openGlobalBoard } from "./helpers/board-topbar";
import { videoIfAllowed } from "./helpers/recording";
import { boardCommand, closeBoardSheet } from "./helpers/board-sheet";
import { projectIdForPath } from "../../shared/board";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-goal-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const GOAL = "Ship the first version";
let topicId: string | null = null;

async function openBoard(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, new RegExp(basename(PROJECT_PATH))).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
}

/** The goals' commands are in the «Group by» menu at any width, on the bar or in its sheet; the bar has their buttons only where they fit. */
async function openGoalCommands(page: Page) {
  await (await boardCommand(page, "board-group-by")).click();
  await expect(page.getByTestId("goal-menu-new")).toBeVisible();
}

/** How far the bar's content runs past its right edge, and how far it would without the goals. */
const barOverflow = (page: Page) => page.getByTestId("board-toolbar").evaluate((el) => {
  const past = () => el.scrollWidth - el.clientWidth;
  const slot = el.querySelector<HTMLElement>('[data-testid="board-goal-slot"]');
  const now = past();
  if (!slot) return { now, added: 0 };
  slot.style.display = "none";
  const without = past();
  slot.style.display = "";
  return { now, added: now - without };
});

test.describe("Goal card", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-goal" }));
    topicId = (await createTopic(request, "E2E-Goal", { projectPath: PROJECT_PATH })).id;
    const post = async <T,>(path: string, data: unknown): Promise<T> => {
      const res = await request.post(`${E2E_BASE}${path}`, { data });
      expect(res.ok()).toBe(true);
      return (await res.json()) as T;
    };
    for (const [area, text, status] of [["Screens", "Approve the new screen", "review"], ["Server", "Write the endpoint", "todo"]]) {
      const card = await post<{ id: string }>(`/api/boards/${PROJECT_ID}/tasks`, { text, status });
      const { id: areaId } = await post<{ id: string }>("/api/plan/areas", { projectId: PROJECT_ID, name: area });
      const { id: milestoneId } = await post<{ id: string }>("/api/plan/milestones", { areaId, title: GOAL });
      const link = await request.put(`${E2E_BASE}/api/plan/links/${card.id}`, { data: { milestoneId } });
      expect(link.ok()).toBe(true);
    }
    // A goal with no card yet: it takes no room in the columns.
    const { id: emptyArea } = await post<{ id: string }>("/api/plan/areas", { projectId: PROJECT_ID, name: "Later" });
    await post("/api/plan/milestones", { areaId: emptyArea, title: "An empty goal" });
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });

  // The bar has two goal buttons here, because a goal is alive: it must not run past its edge.
  for (const theme of ["light", "dark"] as const) {
    test(`the goal commands never push the board bar past its edge, ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 3440, height: 1300 });
      await page.goto(E2E_BASE);
      await openBoard(page);
      const bar = page.getByTestId("board-toolbar");
      await expect(page.getByTestId("goal-card")).toHaveCount(1);

      for (const scope of ["Questo progetto", "Tutti i progetti"]) {
        await bar.getByRole("button", { name: scope }).click();
        for (const width of [3440, 1440, 768]) {
          await page.setViewportSize({ width, height: 900 });
          const buttons = bar.getByTestId("board-goal-cards-toggle");
          if (width === 3440) {
            await expect(buttons).toBeVisible();
            await expect(bar.getByTestId("board-new-goal")).toBeVisible();
          }
          // Where the other controls already fill the bar, it scrolls: the buttons leave it to them.
          if (width === 768) await expect(buttons).toHaveCount(0);
          await expect.poll(async () => (await barOverflow(page)).added, { message: `${scope} at ${width}px` }).toBeLessThanOrEqual(0);
          if (width === 3440 || (width === 1440 && scope === "Questo progetto")) {
            await expect.poll(async () => (await barOverflow(page)).now, { message: `${scope} at ${width}px` }).toBeLessThanOrEqual(1);
          }
          await openGoalCommands(page);
          await expect(page.getByTestId("goal-menu-cards-toggle")).toBeVisible();
          await info.attach(`bar-${scope}-${width}-${theme}`, { body: await page.screenshot({ path: info.outputPath(`bar-${scope.replaceAll(" ", "-")}-${width}-${theme}.png`) }), contentType: "image/png" });
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("goal-menu-new")).toHaveCount(0);
          await closeBoardSheet(page);
        }
        await page.setViewportSize({ width: 3440, height: 1300 });
      }

      // On a phone too, where the board can be mounted again.
      await page.setViewportSize({ width: 375, height: 800 });
      await expect(page.getByTestId("board-goal-cards-toggle")).toHaveCount(0);
      await openGoalCommands(page);
      await page.screenshot({ path: info.outputPath(`bar-375-${theme}.png`) });
    });

    // No file pane beside it: the board of every project has more room.
    test(`the bar of the board of every project fits with the goals, ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(E2E_BASE);
      await openGlobalBoard(page);
      await expect(page.getByTestId("goal-card")).toHaveCount(1);
      await expect.poll(async () => (await barOverflow(page)).now).toBeLessThanOrEqual(1);
      await openGoalCommands(page);
      await page.screenshot({ path: info.outputPath(`bar-global-1440-${theme}.png`) });
    });
  }

  test("the menu of a row waits for the pointer that walks to it", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(E2E_BASE);
    await openBoard(page);
    await page.getByTestId("kanban-board").getByTestId("goal-card").click();
    const panel = page.getByTestId("goal-panel");
    const label = /Sposta in un altro gruppo|Move to another group/;

    const moveCard = async (from: string, to: string) => {
      const group = panel.getByRole("button", { name: new RegExp(`^${from}`) });
      if ((await group.getAttribute("aria-expanded")) !== "true") await group.click();
      const row = panel.getByTestId("goal-group").getByTestId("goal-row").filter({ hasText: "Write the endpoint" });
      await row.hover();
      await row.getByRole("button", { name: label }).click();
      const entry = page.getByRole("menu", { name: label }).getByRole("menuitem", { name: to });
      const box = (await entry.boundingBox())!;
      // The buttons of a row are there only under the pointer: this one goes away on the way.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
      await expect(row.getByRole("button", { name: label })).toBeHidden();
      expect(await entry.boundingBox()).toEqual(box);
      const saved = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/api/plan/links/"));
      await page.mouse.down();
      await page.mouse.up();
      expect((await saved).ok()).toBe(true);
    };
    await moveCard("Server", "Screens");
    // And back, so the goal is as the next test expects it.
    await moveCard("Screens", "Server");
  });

  test("gathers its cards, opens on the right and is edited there", async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(E2E_BASE);
    await openBoard(page);

    const board = page.getByTestId("kanban-board");
    const goal = board.getByTestId("goal-card");
    await expect(goal).toHaveCount(1);
    await expect(goal).toContainText(GOAL);
    // Nothing closed yet: the server has no pace to read a date from.
    await expect(goal).toHaveAttribute("data-goal-state", "no_pace");
    await expect(board.getByTestId("kanban-columns-row").getByText("Approve the new screen")).toBeVisible();
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toHaveCount(0);

    await openGoalCommands(page);
    await page.getByTestId("goal-menu-cards-toggle").click();
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toBeVisible();
    await openGoalCommands(page);
    await page.getByTestId("goal-menu-cards-toggle").click();
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toHaveCount(0);

    // The empty goal is not a column card: the goals command lists it.
    await openGoalCommands(page);
    await expect(page.getByTestId("goal-menu-other")).toContainText("An empty goal");
    await page.keyboard.press("Escape");
    await closeBoardSheet(page);

    await goal.click();
    const panel = page.getByTestId("goal-panel");
    await panel.getByRole("button", { name: /^Server/ }).click();
    await panel.getByTestId("goal-group").getByTestId("goal-row").filter({ hasText: "Write the endpoint" }).getByRole("button").first().click();
    await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("goal-group").getByTestId("goal-row").filter({ hasText: "Write the endpoint" })).toBeVisible();

    for (const [width, height] of [[375, 800], [768, 900], [1440, 900], [3440, 1300]]) {
      await page.setViewportSize({ width, height });
      await info.attach(`goal-${width}`, { body: await page.screenshot(), contentType: "image/png" });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // Crossing into the phone layout can remount the board, which closes what was open in it.
    await goal.click();

    await panel.getByTestId("goal-rename").click();
    await panel.locator("input:not([type=file])").fill("Ship version one");
    await panel.locator("input:not([type=file])").press("Enter");
    await expect(goal).toContainText("Ship version one");

    await panel.getByTestId("goal-dissolve").click();
    await page.getByRole("dialog").getByRole("button", { name: /Elimina versione|Delete version/ }).click();
    await expect(board.getByTestId("goal-card")).toHaveCount(0);
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toBeVisible();
  });
});
