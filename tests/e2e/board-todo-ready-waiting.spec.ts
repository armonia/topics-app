/**
 * board-todo-ready-waiting.spec.ts: Todo is split into «Ready» and a folded
 * «Waiting» group; the fold survives a reload.
 *
 * The split follows the server's `queueReason.tone`, so the fixture uses the
 * reason that is easy to create over the API: a card queued behind another.
 */
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane, deleteTask } from "./helpers/api-fixtures";
import { mkdirSync, writeFileSync } from "fs";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE, sessionTokenHeaders } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { openAddMenuItem } from "./helpers/add-menu";
import { blockedBy } from "./helpers/card-wait";

hermetic(test);

const PROJECT_PATH = canonicalTmpDir("e2e-todo-split");
const PROJECT_ID = boardIdForPath(PROJECT_PATH);
const createdTasks: string[] = [];
let projectTopicId: string | null = null;

async function createTask(request: any, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: body });
  expect(res.ok()).toBe(true);
  const task = (await res.json()) as { id: string };
  createdTasks.push(`${PROJECT_ID}:${task.id}`);
  return task;
}

async function openBoard(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  const btn = projectRow(page, /e2e-todo-split/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("Todo: Ready and Waiting", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-todo-split" }));
    projectTopicId = (await createTopic(request, "E2E-TodoSplit", { projectPath: PROJECT_PATH })).id;
  });

  test.afterAll(async ({ request }) => {
    for (const key of [...createdTasks].reverse()) {
      const [pid, tid] = key.split(":");
      await deleteTask(request, pid, tid);
    }
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test("waiting cards fold under the ready ones and the fold is remembered", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-TODO-SPLIT-01" });
    const blocker = await createTask(request, { text: "Blocker card", status: "in_progress" });
    const ready = await createTask(request, { text: "Ready card", status: "todo" });
    const waiting = await createTask(request, { text: "Queued card", status: "todo", blockedByTaskId: blocker.id });

    // A card parked until a future time (wait_reason + wait_minutes), created through the session door.
    const sessionKey = `topic:${projectTopicId!.slice(0, 8)}`;
    const deferredRes = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/tasks`, {
      data: { text: "Deferred card", wait_reason: "Wait for tomorrow", wait_minutes: 600 },
      headers: sessionTokenHeaders(sessionKey),
    });
    expect(deferredRes.status()).toBe(201);
    const deferred = (await deferredRes.json()) as { id: string };
    createdTasks.push(`${PROJECT_ID}:${deferred.id}`);

    await page.goto("/");
    await openBoard(page);

    const column = page.getByTestId("kanban-column-todo");
    await expect(column.locator(`[data-task-card="${ready.id}"]`)).toBeVisible({ timeout: 10000 });
    await expect(column.getByTestId("kanban-todo-ready-header")).toContainText("(1)");
    const toggle = column.getByTestId("kanban-todo-waiting-toggle");
    await expect(toggle).toContainText("(2)");
    await expect(column.locator(`[data-task-card="${waiting.id}"]`)).toHaveCount(0);
    await expect(column.locator(`[data-task-card="${deferred.id}"]`)).toHaveCount(0);

    await toggle.click();
    await expect(column.locator(`[data-task-card="${deferred.id}"]`)).toBeVisible();
    await expect(column.locator(`[data-task-card="${waiting.id}"]`)).toBeVisible();
    await expect(blockedBy(column.locator(`[data-task-card="${waiting.id}"]`))).toBeVisible();

    await page.reload();
    // The pane layout survives a reload: reopen the board only when it is not already there.
    // `isVisible` ignores its timeout and answers at once: right after the reload the restored
    // board was not drawn yet, openBoard raced the restore and found no + menu (run 49195304996).
    const restored = await page.getByTestId("kanban-board").waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false);
    if (!restored) await openBoard(page);
    await expect(page.getByTestId("kanban-column-todo").locator(`[data-task-card="${waiting.id}"]`)).toBeVisible({ timeout: 10000 });
    await page.getByTestId("kanban-todo-waiting-toggle").click();
    await expect(page.getByTestId("kanban-column-todo").locator(`[data-task-card="${waiting.id}"]`)).toHaveCount(0);
  });
});
