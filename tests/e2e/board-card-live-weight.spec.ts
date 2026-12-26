/**
 * board-card-live-weight.spec.ts - a card in progress says what it weighs on
 * this machine, measured, on its own row; the load gauge says the sum.
 *
 * The live weights are served through `page.route` on
 * `/api/usage/live-weights` (the server samples them on the dispatcher's
 * beat from the real process table; here the reading is fixed so the words are
 * exact). The row's chip and the gauge's "Details" line are both read, and the
 * row is screenshotted for the card's preview.
 *
 * @covers MACHINE-44
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { removeTmpDir } from "./helpers/file-project";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const BASE = E2E_BASE;
const NAME = "e2e-liveweight";
const PROJECT_PATH = `${realpathSync("/tmp")}/${NAME}-${Date.now()}`;
const PROJECT_ID = boardIdForPath(PROJECT_PATH);
const SHOTS = join(process.cwd(), "test-results", "card-live-weight");

let projectTopicId: string | null = null;
const createdTasks: string[] = [];

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") {
    await projectsSection.click();
  }
  const row = projectRow(page, new RegExp(NAME));
  await expect(row).toBeVisible({ timeout: 10000 });
  await row.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("The live weight of a card in progress", () => {
  test.describe.configure({ timeout: 90_000 });
  test.use({ deviceScaleFactor: 2 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: NAME }, null, 2));
    const topic = await createTopic(request, NAME, { projectPath: PROJECT_PATH });
    projectTopicId = topic.id;
  });

  test.afterAll(async ({ request }) => {
    for (const id of [...createdTasks].reverse()) await deleteTask(request, PROJECT_ID, id);
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await holdDispatchReconcile(page.request, 90_000);
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
    await page.setViewportSize({ width: 1600, height: 900 });
  });

  test("LIVE-01: the row shows memory and CPU measured; the gauge's details show the sum and the sampling cost", async ({ page, request }) => {
    const res = await request.post(`${BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: "Rewrite the pricing page" } });
    expect(res.ok()).toBe(true);
    const task = (await res.json()) as { id: string };
    createdTasks.push(task.id);
    const moved = await request.patch(`${BASE}/api/boards/${PROJECT_ID}/tasks/${task.id}`, { data: { status: "in_progress" } });
    expect(moved.ok()).toBe(true);

    await page.route((url) => url.pathname === "/api/usage/live-weights", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          cards: [{ taskId: task.id, memMB: 1611, peakMB: 2140, checkMB: 1024, checkPeakMB: 1500, cpuPct: 2.34, peakCpuPct: 9, diskBytesPerSec: 2048, peakDiskBytesPerSec: 4096, samples: 12, at: Date.now() }],
          cost: { samples: 12, cpuMsPerSample: 4.2, coreSharePct: 0.042, machinePct: 0.003 },
          intervalMs: 10_000,
        }),
      }));

    await page.goto("/");
    await openProjectBoard(page);

    const card = page.locator(`[data-task-card="${task.id}"]`);
    await expect(card).toBeVisible({ timeout: 10000 });
    const chip = card.getByTestId("card-live-weight");
    // The card weighs 1611 MB with its pre-review check tree (1024 MB) already inside: the chip never adds it again.
    await expect(chip).toHaveText("1.6 GB · 2.3% CPU", { timeout: 15000 });
    await expect(chip).toHaveAttribute("title", /2\.1 GB/);
    await expect(chip).toHaveAttribute("title", /check pre-review 1\.0 GB/);
    // The BOARD with the card in progress and its chip, at the four widths of the proof.
    const column = page.getByTestId("kanban-column-in_progress");
    for (const width of [375, 768, 1440, 3440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(chip).toBeVisible();
      await page.getByTestId("kanban-board").screenshot({ path: join(SHOTS, `board-${width}.png`) });
    }
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect(column).toBeVisible();
    await card.screenshot({ path: join(SHOTS, "01-card-row.png") });

    const gauge = page.getByTestId("kanban-column-in_progress").getByTestId("dispatch-load-gauge");
    await gauge.click();
    const details = page.getByTestId("dispatch-load-details");
    await details.locator("summary").click();
    await expect(page.getByTestId("dispatch-load-live-weight")).toContainText("1.6 GB");
    await expect(page.getByTestId("dispatch-load-live-weight")).toContainText("< 0.01%");
  });
});
