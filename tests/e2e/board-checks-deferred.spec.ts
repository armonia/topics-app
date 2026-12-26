/**
 * board-checks-deferred.spec.ts: the checks line of a card whose e2e is deferred
 * to the merge group (card 1a8947b7, follow-up of 978bcf9b).
 *
 * The checks are STUBBED on the task response, as in board-task-panels-i18n.spec.ts:
 * `runChecksGate` only runs inside an authenticated agent delivery. The component
 * under test stays production code.
 *
 * @covers KANBAN-CHECKS-DEFERRED-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { openAddMenuItem } from "./helpers/add-menu";
import { projectRow } from "./helpers/project-row";
import { createTopic, deleteTopic, deleteTask, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);

const API = `${E2E_BASE}/api`;
const REPO = canonicalTmpDir("topics-e2e-checksdeferred");
const PROJECT_ID = boardIdForPath(REPO);
const TITLE = "Checks deferred E2E";

const CHECK_RUNS = [
  { name: "typecheck", cmd: "bun run typecheck", ok: true, code: 0, ms: 4200, timedOut: false, tail: "" },
  { name: "e2e", cmd: "gh-ci e2e", ok: true, code: 0, ms: 900, timedOut: false, skipped: true, deferredToQueue: true, tail: "SKIPPED: the merge group runs the whole e2e suite" },
];

let projectTopicId: string | null = null;
let taskId: string | null = null;

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") await projectsSection.click();
  const btn = projectRow(page, /topics-e2e-checksdeferred/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const alreadyOpen = page.getByTestId("kanban-board");
  if (await alreadyOpen.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false)) return;
  const item = await openAddMenuItem(page, "new-tab-create-kanban");
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("Board · checks with the e2e deferred", () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(REPO, { recursive: true });
    writeFileSync(`${REPO}/package.json`, JSON.stringify({ name: "e2e-checksdeferred" }, null, 2));
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) {
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: REPO });
    }
    const project = await request.post(`${API}/projects`, { data: { name: `e2e-checksdeferred-${Date.now()}`, path: REPO } });
    expect(project.ok()).toBe(true);
    projectTopicId = (await createTopic(request, "E2E-ChecksDeferred", { projectPath: REPO })).id;
    const taskRes = await request.post(`${API}/boards/${PROJECT_ID}/tasks`, { data: { text: TITLE, status: "review" } });
    expect(taskRes.ok()).toBe(true);
    taskId = ((await taskRes.json()) as { id: string }).id;
  });

  test.afterAll(async ({ request }) => {
    if (taskId) await deleteTask(request, PROJECT_ID, taskId);
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(REPO);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, REPO);
    await seedProjectPane(page.request, REPO);
  });

  for (const width of [390, 1440]) {
    test(`CHECKS-DEFERRED-01: deferred e2e reads as deferred, no red, at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route(
        (url) => url.pathname === `/api/boards/${PROJECT_ID}/tasks/${taskId}`,
        async (route) => {
          const res = await route.fetch();
          const body = (await res.json()) as { task?: Record<string, unknown> };
          if (body?.task) {
            body.task.checksState = "pass";
            body.task.checksAt = "2026-12-19T09:30:00.000Z";
            body.task.checks = CHECK_RUNS;
          }
          await route.fulfill({ response: res, json: body });
        },
      );
      await page.goto("/");
      await openProjectBoard(page);
      await page.getByTestId("kanban-column-review").getByText(TITLE).click();
      const drawer = page.getByTestId("task-detail-drawer");
      await expect(drawer).toBeVisible({ timeout: 10000 });
      await drawer.getByTestId("task-delivery-toggle").click();
      await expect(drawer.getByTestId("task-delivery-panel")).toBeVisible({ timeout: 10000 });

      const line = drawer.getByText(/e2e \(rimandato al gruppo di merge\)/);
      await expect(line).toBeVisible({ timeout: 10000 });
      await expect(drawer.getByText(/Checks (ROSSI|NON MISURATI)/)).toHaveCount(0);
      await line.scrollIntoViewIfNeeded();
      // The text must be fully visible, not clipped by an ellipsis.
      const clipped = await line.evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
      expect(clipped).toBe(false);
      await page.screenshot({ path: testInfo.outputPath(`checks-deferred-${width}.png`) });
    });
  }
});
