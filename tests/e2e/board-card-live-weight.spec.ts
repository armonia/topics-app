/**
 * board-card-live-weight.spec.ts - a card in progress says what it weighs on
 * this machine, measured, in its panel; the load gauge says the sum.
 *
 * The live weights are served through `page.route` on
 * `/api/usage/live-weights` (the server samples them on the dispatcher's
 * beat from the real process table; here the reading is fixed so the words are
 * exact). The panel's lines and the gauge's "Details" line are both read. Not on
 * the card's face: nobody acted on it there (KANBAN-WORK-METER-03).
 *
 * @covers MACHINE-44, KANBAN-WORK-METER-03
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

  test("LIVE-01: the panel shows memory and CPU measured, the card does not; the gauge's details show the sum and the sampling cost", async ({ page, request }) => {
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

    // The branch of the same card says less: its slice of the server alone (USAGE-38).
    let branch = true;
    const row = {
      id: `card:${task.id}`, kind: "card", title: "Rewrite the pricing page", cpuPct: 1.7, memMB: 147, startedAt: null, state: "working", reason: null,
      quotaPct: null, elsewhere: null, count: null, open: { cardId: task.id }, children: [],
    };
    await page.route("**/api/usage/consumption/tree?session=*", (route) =>
      route.fulfill({ json: { at: Date.now(), windowS: 4, root: branch ? row : null, overPct: null } }));

    await page.goto("/");
    await openProjectBoard(page);

    const card = page.locator(`[data-task-card="${task.id}"]`);
    await expect(card).toBeVisible({ timeout: 10000 });
    await expect(card.getByText(/ GB|% CPU/)).toHaveCount(0);
    await card.click();
    const drawer = page.getByTestId("task-detail-drawer");
    await drawer.getByTestId("task-details-toggle").click();
    // Two readings of one card, 147 MB and 1611: the panel has the branch's, in the line as in the row, and no second processor.
    const memory = drawer.getByTestId("session-weight-memory");
    const line = drawer.locator("li", { has: page.getByTestId("session-weight-memory") });
    await expect(memory).toHaveText("147 MB", { timeout: 15000 });
    await expect(line).toHaveText(/^Memoria147 MB$/);
    await expect(drawer.getByTestId("consumption-memory").first()).toHaveText("147 MB");
    await expect(drawer.getByTestId("consumption-cpu").first()).toHaveText("1,7%");
    await expect(drawer.getByTestId("session-weight-cpu")).toHaveCount(0);
    await drawer.screenshot({ path: join(SHOTS, "02-panel-with-its-branch.png") });
    // No branch: the other reading answers, under a name that says what it counts. The checks (1024 MB) are inside it, the hover names them.
    branch = false;
    await expect(memory).toHaveText("1,6 GB", { timeout: 15000 });
    await expect(line).toContainText("Memoria, servizi di Topics compresi");
    await expect(line).toHaveAttribute("title", /controlli prima della review 1\.0 GB/);
    await expect(drawer.getByTestId("session-weight-cpu")).toHaveText("2,3%");
    await drawer.screenshot({ path: join(SHOTS, "01-panel.png") });
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    const gauge = page.getByTestId("kanban-column-in_progress").getByTestId("dispatch-load-gauge");
    await gauge.click();
    const details = page.getByTestId("dispatch-load-details");
    await details.locator("summary").click();
    await expect(page.getByTestId("dispatch-load-live-weight")).toContainText("1.6 GB");
    await expect(page.getByTestId("dispatch-load-live-weight")).toContainText("< 0.01%");
  });
});
