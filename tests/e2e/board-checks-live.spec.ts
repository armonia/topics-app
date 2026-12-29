/**
 * EACH PRE-REVIEW CHECK IS ON THE CARD FROM ITS START TO ITS END.
 *
 * The card said «2/5» and nothing else for the whole round; the drawer of a card
 * still in progress, which is when the round runs, said nothing at all.
 *
 * The rows are put on the task the way the server writes them, in the answer and
 * in the `task:updated` frame: a round only runs inside an agent's delivery. That
 * the server writes them is `tasks.checks-ci.test.ts` and the parity of the flow.
 *
 * @covers KANBAN-CHECKLIVE-01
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
import { livePhotos } from "./helpers/live-photo";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { wholeAnswer } from "./helpers/whole-answer";

hermetic(test);

const API = `${E2E_BASE}/api`;
const REPO = canonicalTmpDir("topics-e2e-checkslive");
const PROJECT_ID = boardIdForPath(REPO);
const TITLE = "Checks live E2E";

type Step = { name: string; state: string; since?: number; ms?: number };
const progress = (steps: Step[]) => ({ done: steps.filter((s) => s.ms !== undefined).length, total: steps.length, steps });

let projectTopicId: string | null = null;
let taskId: string | null = null;

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") await projectsSection.click();
  const btn = projectRow(page, /e2e-checkslive/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const alreadyOpen = page.getByTestId("kanban-board");
  if (await alreadyOpen.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false)) return;
  const item = await openAddMenuItem(page, "new-tab-create-kanban");
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("Board · the checks while they run", () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(REPO, { recursive: true });
    writeFileSync(`${REPO}/package.json`, JSON.stringify({ name: "e2e-checkslive" }, null, 2));
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) {
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: REPO });
    }
    const project = await request.post(`${API}/projects`, { data: { name: `e2e-checkslive-${Date.now()}`, path: REPO } });
    expect(project.ok()).toBe(true);
    projectTopicId = (await createTopic(request, "E2E-ChecksLive", { projectPath: REPO })).id;
    const taskRes = await request.post(`${API}/boards/${PROJECT_ID}/tasks`, { data: { text: TITLE, status: "in_progress" } });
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
    test(`each check lights up when it starts and changes when it ends, at ${width}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const photos = livePhotos(page, info, width);
      const now = Date.now();
      let steps: Step[] = [{ name: "typecheck", state: "running", since: now - 12_000 }, { name: "lint", state: "waiting" }, { name: "e2e", state: "waiting" }];
      let verdict: Record<string, unknown> | null = null;
      // Every write of the server moves it, and the open drawer reads the card again on that.
      let updatedAt = new Date(now).toISOString();
      const measured = (task: Record<string, unknown>) => Object.assign(task, { updatedAt }, verdict ?? { checksState: "running", checksProgress: progress(steps) }, verdict ? { checksProgress: undefined } : {});
      await page.route((url) => url.pathname.startsWith(`/api/boards/${PROJECT_ID}/tasks`), async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const res = await wholeAnswer(route);
        const body = (await res.json()) as { task?: Record<string, unknown>; tasks?: Array<Record<string, unknown>> };
        for (const task of [body.task, ...(body.tasks ?? [])]) if (task?.id === taskId) measured(task);
        await route.fulfill({ response: res, json: body });
      });
      const ws = await interceptWebSocket(page);
      const say = async () => {
        updatedAt = new Date().toISOString();
        const { task } = (await (await page.request.get(`${API}/boards/${PROJECT_ID}/tasks/${taskId}`)).json()) as { task: Record<string, unknown> };
        ws.send({ type: "task:updated", projectId: PROJECT_ID, task: measured(task) });
      };
      await page.goto("/");
      await openProjectBoard(page);
      const card = page.getByTestId("kanban-column-in_progress").getByText(TITLE);
      await expect(card).toBeVisible({ timeout: 10_000 });
      await card.scrollIntoViewIfNeeded();
      // Soft: with the name missing from the card, the drawer is still worth a look.
      await photos.at("card", expect.soft(page.getByTestId("card-checks-running")).toHaveText(/check 0\/3· typecheck/, { timeout: 5_000 }));

      await card.click();
      const drawer = page.getByTestId("task-detail-drawer");
      await expect(drawer).toBeVisible({ timeout: 10_000 });
      const list = drawer.getByTestId("check-steps");
      const rows = drawer.getByTestId("check-step");
      const states = () => rows.evaluateAll((els) => els.map((el) => el.getAttribute("data-state")));
      await photos.at("first-running", expect(rows).toHaveCount(3, { timeout: 5_000 }));
      await expect.poll(states).toEqual(["running", "waiting", "waiting"]);
      await expect(rows.nth(0)).toHaveText(/^typecheckgira da (\d+ s|1 min( \d+ s)?)$/);
      await expect(rows.nth(1)).toHaveText("lintin attesa");
      const height = (await list.boundingBox())!.height;
      // Under the title, in the place of the chip that said the same, and in the person's words.
      const live = drawer.getByTestId("task-checks-live");
      await expect(live).toContainText("Controlli prima della revisione, 0 di 3");
      await expect(drawer).not.toContainText("pre-review");
      await expect(drawer.getByTestId("task-head-checks")).toHaveCount(0);
      const title = (await drawer.getByTestId("task-brief-header").boundingBox())!;
      expect((await live.boundingBox())!.y).toBeGreaterThanOrEqual(title.y + title.height);

      steps = [{ name: "typecheck", state: "pass", ms: 73_000 }, { name: "lint", state: "queued", since: now - 40_000 }, { name: "e2e", state: "waiting" }];
      await say();
      await expect.poll(states).toEqual(["pass", "queued", "waiting"]);
      await expect(rows.nth(0)).toHaveText(/^typecheck1 min 13 s$/);
      await expect(rows.nth(1)).toHaveText(/^lintin fila da /);

      steps = [steps[0]!, { name: "lint", state: "fail", ms: 4_200 }, { name: "e2e", state: "running", since: Date.now() - 3_000 }];
      await say();
      await expect.poll(states).toEqual(["pass", "fail", "running"]);
      expect((await list.boundingBox())!.height).toBe(height);
      // No name and no time is cut on this width.
      for (const row of await rows.all()) expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await photos.shot("one-over-one-red");

      // With the verdict the list is gone.
      verdict = { checksState: "pass", checksAt: "2026-12-28T09:30:00.000Z" };
      await say();
      await expect(list).toHaveCount(0);
    });
  }
});
