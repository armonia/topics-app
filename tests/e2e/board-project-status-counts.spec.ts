/**
 * board-project-status-counts.spec.ts — card be27219e.
 *
 * The project's Board tab shows the per-status counts, like the global Board.
 * The proof is the real surface: the project board (not an example topic) with
 * cards in several statuses, column counts visible, at 1440 and 375, and the
 * global board beside it.
 *
 * @covers SIDEBAR-STATUS-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { hermetic } from "./fixtures/hermetic";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { removeTmpDir } from "./helpers/file-project";
import { projectIdForPath } from "../../shared/board";

hermetic(test);

const PROJECT_PATH = `${realpathSync("/tmp")}/e2e-board-counts-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const STATUSES = ["backlog", "todo", "in_progress", "review", "done"] as const;
const PER_STATUS: Record<(typeof STATUSES)[number], number> = { backlog: 2, todo: 1, in_progress: 3, review: 2, done: 1 };
const WIDTHS = [1440, 375] as const;

let topicId: string | null = null;
const created: string[] = [];

async function shot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}

/** The count the column header shows must be the number of cards seeded in it. */
async function expectColumnCounts(page: Page) {
  for (const status of STATUSES) {
    await expect(page.getByTestId(`kanban-column-count-${status}`), `column ${status}`).toHaveText(String(PER_STATUS[status]), { timeout: 15000 });
  }
}

test.describe("project Board tab: per-status counts", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-board-counts" }));
    topicId = (await createTopic(request, "E2E-Board-Counts", { projectPath: PROJECT_PATH })).id;
    expect((await request.patch(`${E2E_BASE}/api/all-boards/settings`, { data: { autoDispatch: false } })).ok()).toBe(true);
    for (const status of STATUSES) {
      for (let i = 1; i <= PER_STATUS[status]; i++) {
        // A card cannot be born closed: create it in backlog, then move it to done.
        const bornStatus = status === "done" ? "backlog" : status;
        const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: `Counts ${status} ${i}`, status: bornStatus } });
        expect(res.ok(), await res.text()).toBe(true);
        const id = ((await res.json()) as { id: string }).id;
        created.push(id);
        if (status === "done") {
          const patch = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${id}`, { data: { status: "done" } });
          expect(patch.ok(), await patch.text()).toBe(true);
        }
      }
    }
  });

  test.afterAll(async ({ request }) => {
    for (const id of created) await deleteTask(request, PROJECT_ID, id).catch(() => {});
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  for (const width of WIDTHS) {
    test(`project board tab at ${width}px shows the counts per column, global board beside it`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");

      // The project board, from the project window's "+" menu.
      const section = page.getByRole("button", { name: /sezione Progetti/ });
      if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
      const row = projectRow(page, /e2e-board-counts/);
      if (width < 768) {
        // Phone layout: the sidebar is a drawer, reach the project through it if the row is not on screen.
        if (!(await row.isVisible().catch(() => false))) await page.getByTitle("Mostra o nascondi la colonna").first().click().catch(() => {});
      }
      await expect(row).toBeVisible({ timeout: 15000 });
      await row.click();
      const win = page.locator('[data-testid="project-window"][data-project-path*="e2e-board-counts"]');
      await expect(win).toBeVisible({ timeout: 15000 });
      await (await openAddMenuItem(page)).click();
      await expect(win.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
      await expectColumnCounts(page);
      await shot(page, info, `project-board-${width}`);

      // The global board, same cards, same counts.
      await resetPaneStore(page.request, []);
      await page.goto("/");
      if (width < 768) {
        // Phone layout: the sidebar's "+" is not on screen; the board has its own door.
        const door = page.getByTestId("mobile-chrome-board");
        if (await door.isVisible({ timeout: 5000 }).catch(() => false)) await door.click();
        else await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
      } else {
        // With a project in front «+» is that project's: the general board has its door in the column.
        // Said again until it is there: before the app listens, the event is lost.
        await expect(async () => {
          await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
          await expect(page.locator('[data-testid="kanban-board"]:not([data-testid="project-window"] *)')).toBeVisible({ timeout: 2_000 });
        }).toPass({ timeout: 20_000 });
      }
      // The project window may still be restored on reload: pick the board that is not inside it.
      const globalBoard = page.locator('[data-testid="kanban-board"]:not([data-testid="project-window"] *)');
      await expect(globalBoard).toBeVisible({ timeout: 15000 });
      await expect(globalBoard.getByTestId("kanban-column-count-in_progress")).toBeVisible({ timeout: 15000 });
      await shot(page, info, `global-board-${width}`);
    });
  }
});
