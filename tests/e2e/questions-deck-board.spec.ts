/**
 * A question of a card is answered with the deck's own answer component, and
 * the thread keeps the answer as one line «question -> choice» (card 89609fdb).
 *
 * @covers OPENQ-07
 */
import { test } from "./fixtures/layout.fixture";
import { VIDEO_ON } from "./video-evidence";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane, deleteTask } from "./helpers/api-fixtures";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { openAddMenuItem } from "./helpers/add-menu";
hermetic(test);

const BASE = E2E_BASE;
// The REAL directory, never the string reached through a symlink. The server
// resolves a topic's `projectPath` once, on the way in (`canonicalProjectPath`,
// commit ec3110f0b) and `projectIdForPath` hashes the STRING: on macOS `/tmp`
// is a link to `/private/tmp`, so a board addressed as `/tmp/e2e-qdeck-…` and
// a session bound to the same folder resolved to TWO project ids, and every
// `/api/sessions/:key/tasks…` call here 404-ed (IDOR guard) — locally only,
// because the Linux runner has a real `/tmp`. Same folder, same string, both
// OSes.
const PROJECT_PATH = `${realpathSync("/tmp")}/e2e-qdeck-${Date.now()}`;

const PROJECT_ID = boardIdForPath(PROJECT_PATH);

let projectTopicId: string | null = null;
const createdTasks: string[] = [];

async function apiCreateTask(
  request: import("@playwright/test").APIRequestContext,
  body: { text: string; status?: string },
  projectId = PROJECT_ID,
): Promise<{ id: string; status: string }> {
  const res = await request.post(`${BASE}/api/boards/${projectId}/tasks`, { data: body });
  expect(res.ok()).toBe(true);
  const task = (await res.json()) as { id: string; status: string };
  createdTasks.push(`${projectId}:${task.id}`);
  return task;
}

/** Open the e2e project window by clicking its sidebar row (project-tabs pattern). */
async function openTestProject(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0) {
    const expanded = await projectsSection.getAttribute("aria-expanded");
    if (expanded === "false") await projectsSection.click();
  }
  const btn = projectRow(page, /e2e-qdeck/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  // Anchored on the PROJECT WINDOW, not on `panel-tab-bar`: the standalone bar
  // carries that testid too, so the assertion passed on an empty workspace and
  // proved nothing — then openProjectBoard failed further on with "no + menu
  // with a Board (kanban) entry found", 10 s away from the point where the
  // problem was already visible.
  // AND ANCHORED ON THIS FILE'S PROJECT, not on "a" project window.
  //
  // `getByTestId("project-window")` alone is strict-mode: when another spec file
  // runs in parallel and has opened ITS project, the locator finds two and the
  // assertion dies with "resolved to 2 elements", naming two paths that have
  // nothing to do with each other. Measured 2026-08-26 running board.spec
  // alongside board-subtask-work-chip: `/tmp/e2e-subwork-…` and
  // `/tmp/e2e-qdeck-…` both present. On its own the file always passes — which
  // is why the red showed only in the nightly, the one that runs the whole
  // suite while the PR tier skips this file.
  //
  // `data-project-path` is already on the element: just ask it WHICH.
  await expect(projectWindow(page)).toBeVisible({ timeout: 10000 });
}

/** This file's project window, not any project window. */
function projectWindow(page: Page) {
  return page.locator('[data-testid="project-window"][data-project-path*="e2e-qdeck-"]');
}

/** Open the project board pane via the project window's "+" menu. */
async function openProjectBoard(page: Page) {
  await openTestProject(page);
  // Several tab bars carry a PaneAddMenu trigger (standalone top bar + the
  // project window's) and their DOM order is not guaranteed. Only the project
  // scope lists the "Board" (kanban) entry, so probe triggers until the item
  // shows, closing wrong menus with Escape.
  // VISIBLE triggers only, and never block on one. A leftover pane from an
  // earlier spec (the workspace is shared across the run) contributes a trigger
  // that is in the DOM but not on screen; clicking it used to hang on
  // "visible, enabled and stable" until the whole 60s test budget was gone —
  // which is how this file went red in a full-suite run while passing alone.
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.use({ video: VIDEO_ON });

test.describe("Board question deck", () => {
  test.describe.configure({ timeout: 60_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-qdeck" }, null, 2));
    writeFileSync(
      `${PROJECT_PATH}/favicon.png`,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    );
    projectTopicId = (await createTopic(request, "E2E-QDeck", { projectPath: PROJECT_PATH })).id;
  });

  test.afterAll(async ({ request }) => {
    for (const key of createdTasks) {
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

  for (const [width, height] of [[1440, 900], [375, 812]] as const) {
    test(`answering a card question leaves «question -> choice» at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const text = `Deck ${width} ${Date.now()}`;
      const task = await apiCreateTask(page.request, { text, status: "in_progress" });
      const sessionKey = `topic:${projectTopicId!.slice(0, 8)}`;
      const res = await page.request.post(
        `${BASE}/api/sessions/${encodeURIComponent(sessionKey)}/tasks/${task.id}/comments`,
        { data: { content: "Quale opzione preferisci?", options: ["Opzione alfa", "Opzione beta"], humanAskShort: "Quale opzione preferisci?", humanAskYes: "Il lavoro segue la prima." } },
      );
      expect(res.status()).toBe(201);
      // The agent asks and then goes to review: a status step sits between the
      // question and the answer, and the recap must still pair them.
      const toReview = await page.request.patch(`${BASE}/api/boards/${PROJECT_ID}/tasks/${task.id}`, { data: { status: "review" } });
      expect(toReview.ok()).toBe(true);

      await page.goto("/");
      await openProjectBoard(page);
      await page.getByTestId("kanban-column-review").getByText(text).click();
      const drawer = page.getByTestId("task-detail-drawer");
      const options = drawer.getByTestId("task-question-options");
      await expect(options.getByRole("button", { name: "Opzione alfa", exact: true })).toBeVisible({ timeout: 10000 });
      await page.screenshot({ path: test.info().outputPath(`before-${width}.png`) });

      await options.getByRole("button", { name: "Opzione alfa", exact: true }).click();
      const recap = drawer.getByTestId("task-answer-recap");
      await expect(recap).toBeVisible({ timeout: 10000 });
      await expect(recap.getByTestId("question-answer-question")).toHaveText("Quale opzione preferisci?");
      await expect(recap.getByTestId("question-answer-value")).toHaveText("Opzione alfa");
      await page.screenshot({ path: test.info().outputPath(`after-${width}.png`) });

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
