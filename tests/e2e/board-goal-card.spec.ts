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
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { videoIfAllowed } from "./helpers/recording";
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

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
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

    await board.getByTestId("board-goal-cards-toggle").click();
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toBeVisible();
    await board.getByTestId("board-goal-cards-toggle").click();

    // The empty goal is not a column card: the goals command lists it.
    await board.getByTestId("board-new-goal").click();
    await expect(page.getByTestId("goal-menu-other")).toContainText("An empty goal");
    await page.keyboard.press("Escape");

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
    await panel.locator("input").fill("Ship version one");
    await panel.locator("input").press("Enter");
    await expect(goal).toContainText("Ship version one");

    await panel.getByTestId("goal-dissolve").click();
    await page.getByRole("dialog").getByRole("button", { name: /Elimina obiettivo|Delete goal/ }).click();
    await expect(board.getByTestId("goal-card")).toHaveCount(0);
    await expect(board.getByTestId("kanban-columns-row").getByText("Write the endpoint")).toBeVisible();
  });
});
