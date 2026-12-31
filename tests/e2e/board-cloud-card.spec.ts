/**
 * board-cloud-card.spec.ts — a card is sent to «Cloud Claude» from its page, and
 * reads as such on the board.
 *
 * The cloud is a machine like a paired node: chosen in the card's "where it
 * runs" picker, read in the column as «su Cloud Claude». This spec is the part
 * only a browser can see. What the machine then does with the card (session,
 * branch on origin, bundle planted in the checkout, delivery comment, review)
 * runs on the real server without a browser in
 * `tests/integration/cloud-card-lane.test.ts`, so nothing is dispatched here:
 * the dispatcher stays off and the sessions API points at a closed port.
 */
import { openAddMenuItem } from "./helpers/add-menu";
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectRow } from "./helpers/project-row";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { beat, didascalia } from "./helpers/evidence";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { VIDEO_ON } from "./video-evidence";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);
// The video is the delivery clip: it is kept even when the test passes.
test.use({ video: VIDEO_ON });
const BASE = E2E_BASE;
const STAMP = Date.now();
const ROOT = join(realpathSync(canonicalTmpRoot()), `e2e-cloud-${STAMP}`);
const PROJECT_PATH = join(ROOT, "e2e-cloud-progetto");
const PROJECT_ID = boardIdFor(PROJECT_PATH);
const CARD_TEXT = "Aggiungi il file CIAO.md con un saluto";
const SUMMARY = "Aggiunto CIAO.md con il saluto, verificato con cat.";

type TaskRow = { task: { machineId: string | null } };

async function readTask(request: any, id: string): Promise<TaskRow> {
  const res = await request.get(`${BASE}/api/boards/${PROJECT_ID}/tasks/${id}`);
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

async function openProjectBoard(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  const row = projectRow(page, /e2e-cloud-progetto/);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const board = page.getByTestId("kanban-board");
  if (await board.first().isVisible({ timeout: 3000 }).catch(() => false)) return;
  const item = await openAddMenuItem(page, "new-tab-create-kanban");
  await item.click();
  await expect(board).toBeVisible({ timeout: 10000 });
}

test("a card is sent to «Cloud Claude» from its page and reads as such in the column", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-76" });
  let topicId: string | null = null;
  let taskId: string | null = null;
  let cloudMachineId: string | null = null;
  try {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(join(PROJECT_PATH, "package.json"), JSON.stringify({ name: "e2e-cloud" }));

    const armed = await request.post(`${BASE}/api/test/claude-cloud`, { data: { apiBase: "http://127.0.0.1:9" } });
    expect(armed.ok(), await armed.text()).toBe(true);
    cloudMachineId = ((await armed.json()) as { machine: { id: string } }).machine.id;

    const registered = await request.post(`${BASE}/api/projects`, { data: { name: "e2e-cloud-progetto", path: PROJECT_PATH } });
    expect(registered.ok(), await registered.text()).toBe(true);
    topicId = (await createTopic(request, `E2E-Cloud-${STAMP}`, { projectPath: PROJECT_PATH })).id;
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);

    // The card starts out idle: choosing the place is a person's job, in the card's panel.
    await ensureBoardProject(request, PROJECT_ID);
    const created = await request.post(`${BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: CARD_TEXT, status: "backlog" } });
    expect(created.ok(), await created.text()).toBe(true);
    taskId = ((await created.json()) as { id: string }).id;

    await page.goto("/");
    await openProjectBoard(page);
    const cardEl = page.locator(`[data-task-card="${taskId}"]`);
    await expect(cardEl).toBeVisible({ timeout: 15000 });
    await didascalia(page, "Una card nuova: per ora girerebbe qui, su questo Mac");
    await beat(page, 1800);

    await cardEl.getByText(CARD_TEXT).click();
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer).toBeVisible({ timeout: 10000 });
    await drawer.getByTestId("task-details-toggle").click();
    const chip = drawer.getByTestId("task-node-chip");
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    const option = page.getByRole("option", { name: /Cloud Claude/ });
    await expect(option).toBeVisible({ timeout: 5000 });
    await didascalia(page, "«Dove gira»: fra le macchine c'è Cloud Claude");
    await beat(page, 2000);
    await option.click();
    await expect(chip).toContainText("Cloud Claude", { timeout: 10000 });
    await expect.poll(async () => (await readTask(request, taskId!)).task.machineId, { timeout: 10000 }).toBe(cloudMachineId);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden({ timeout: 5000 });
    await expect(cardEl.getByTestId("card-node-chip")).toContainText("su Cloud Claude", { timeout: 10000 });
    await didascalia(page, "Dalla colonna: «su Cloud Claude»");
    await beat(page, 1800);

    // Delivered by the agent's own route, so the thread holds a real delivery row.
    expect((await request.patch(`${BASE}/api/boards/${PROJECT_ID}/tasks/${taskId}`, { data: { status: "in_progress" } })).ok()).toBe(true);
    const bound = await request.post(`${BASE}/api/test/tasks/${taskId}/bind-topic`, { data: { topicId } });
    expect(bound.ok(), await bound.text()).toBe(true);
    const delivered = await request.patch(`${BASE}/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${taskId}`, { data: { status: "review", summary: SUMMARY } });
    expect(delivered.ok(), await delivered.text()).toBe(true);

    await cardEl.getByText(CARD_TEXT).click();
    await expect(drawer).toBeVisible({ timeout: 10000 });
    await expect(drawer).toContainText(SUMMARY, { timeout: 15000 });
    await didascalia(page, "In review, col riassunto della consegna");
    await beat(page, 2600);
  } finally {
    if (taskId) {
      await request.patch(`${BASE}/api/boards/${PROJECT_ID}/tasks/${taskId}`, { data: { machineId: null } }).catch(() => {});
      await deleteTask(request, PROJECT_ID, taskId).catch(() => {});
    }
    await request.post(`${BASE}/api/test/claude-cloud`, { data: { apiBase: null } }).catch(() => {});
    if (cloudMachineId) await request.delete(`${BASE}/api/machines/${cloudMachineId}`).catch(() => {});
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
    removeTmpDir(ROOT);
  }
});
