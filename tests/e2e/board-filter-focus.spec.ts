/**
 * board-filter-focus.spec.ts — the focus ring of a filter control stays INSIDE it.
 *
 * @covers KANBAN-68, KANBAN-69
 *
 * THE DEFECT, reported on 29/08: focusing the priority field drew a border
 * that sprouted off the control, because every outline sat 2px outside. The
 * app's one rule (`index.css`, «WHAT HAS THE FOCUS») now draws inside: a line
 * on the shell (`focus-box`), a ring inside the 12px remove button.
 *
 * WHY THIS MEASURES TWO THINGS. Removing an outline is easy and a test that
 * only checked its absence would pass on a control with NO focus affordance at
 * all - which is worse than the border. So the line must also be PAINTED, with
 * a negative offset, which is what forbids it from sticking out.
 */
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { mkdirSync, writeFileSync } from "fs";
import { boardCommand } from "./helpers/board-sheet";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { haloFaults } from "./helpers/halo-room";
import { openThisBoard } from "./helpers/open-this-board";
import { openBoardSettings } from "./helpers/board-sheet";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const BASE = E2E_BASE;
const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-filter-focus-${Date.now()}`;
const PROJECT_ID = boardIdForPath(PROJECT_PATH);

let projectTopicId: string | null = null;
const createdTasks: string[] = [];

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") {
    await projectsSection.click();
  }
  const btn = projectRow(page, /e2e-filter-focus/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });

  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("il fuoco su un filtro della board", () => {
  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-filter-focus" }, null, 2));
    const topic = await createTopic(request, "E2E-FilterFocus", { projectPath: PROJECT_PATH });
    projectTopicId = topic.id;
    const res = await request.post(`${BASE}/api/boards/${PROJECT_ID}/tasks`, {
      data: { text: "un task da filtrare", status: "todo" },
    });
    expect(res.ok()).toBe(true);
    createdTasks.push(((await res.json()) as { id: string }).id);
  });

  test.afterAll(async ({ request }) => {
    for (const id of createdTasks) {
      await request.delete(`${BASE}/api/boards/${PROJECT_ID}/tasks/${id}`).catch(() => {});
    }
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test("KANBAN-68: l'anello resta dentro il campo, e c'e'", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-68" });
    await page.goto("/");
    await openProjectBoard(page);

    const input = await boardCommand(page, "filter-token-input");
    await expect(input).toBeVisible({ timeout: 15000 });

    // A TOKEN FIRST: the remove button is the element that draws the escaping
    // ring, and without a token it does not exist.
    await input.click();
    const option = page.getByRole("option").first();
    await expect(option).toBeVisible({ timeout: 10000 });
    await option.click();
    await page.keyboard.press("Escape");

    const shell = page.getByTestId("filter-token-field");
    await expect(shell.locator("button[aria-label]")).toHaveCount(1);

    // (a) With the field focused, NO descendant may paint the global outline.
    await input.focus();
    const focused = await shell.evaluate((el) => {
      const s = getComputedStyle(el);
      const withOutline = Array.from(el.querySelectorAll("*")).filter((c) => {
        const cs = getComputedStyle(c);
        return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
      }).length;
      return { width: s.outlineWidth, style: s.outlineStyle, offset: s.outlineOffset, withOutline };
    });
    expect(focused.withOutline, "un discendente del campo disegna un contorno suo").toBe(0);

    // (b) And the line IS painted, on the shell and inside its edge — the half that
    // stops this from passing on a control with no focus affordance at all.
    expect(focused, "one line, on the shell, inside it").toMatchObject({ style: "solid", width: "1px", offset: "-1px" });

    // The halo around the shell is whole too, with the token in it (LAYOUT-FOCUS-01).
    expect((await haloFaults(page, '[data-testid="kanban-board"]')).faults).toEqual([]);

    // (c) The affordance is still REACHABLE: the remove button takes focus,
    // and its ring is inside its own shape. A fix by subtraction
    // (tabIndex=-1 on everything) would pass (a) and (b) and fail here.
    const x = shell.locator("button[aria-label]").first();
    await x.focus();
    const suX = await x.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset };
    });
    expect(suX, "the ring of the X is painted, inside it").toEqual({ style: "solid", width: "2px", offset: "-2px" });
  });

  test("LAYOUT-FOCUS-01: in the settings of a board every field has room for its halo", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-FOCUS-01" });
    await page.goto("/");
    await openProjectBoard(page);
    await openBoardSettings(page);
    await openThisBoard(page);
    const { read, faults } = await haloFaults(page);
    expect(faults).toEqual([]);
    expect(read).toBeGreaterThan(3);
  });

  test("LAYOUT-FOCUS-01b: in an open task the reply and the title have room for their halo", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-FOCUS-01" });
    await page.goto("/");
    await openProjectBoard(page);
    await page.getByText("un task da filtrare").first().click();
    await expect(page.getByTestId("task-reply-input")).toBeVisible({ timeout: 15000 });
    const { read, faults } = await haloFaults(page);
    expect(faults).toEqual([]);
    expect(read).toBeGreaterThan(0);
  });

  test("KANBAN-69: il catalogo si apre al volo, e non contraddice mai la board", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-69" });
    await page.goto("/");
    await openProjectBoard(page);

    const input = await boardCommand(page, "filter-token-input");
    await expect(input).toBeVisible({ timeout: 15000 });

    // (a) AT REST the catalogue is already there: clicking with nothing typed
    // shows WHAT can be filtered, grouped. This is the half a search box never
    // had - you cannot type towards something you do not know exists.
    await input.click();
    await expect(page.getByRole("option").first()).toBeVisible({ timeout: 10000 });
    const groups = await page.locator('[id^="bff-cap-"]').count();
    expect(groups, "il catalogo deve aprirsi raggruppato").toBeGreaterThanOrEqual(3);

    // (b) A CAP THAT DECLARES ITSELF. Truncating in silence reads as "there is
    // nothing else"; the caption carries what is left behind.
    const withRest = await page.locator('[id^="bff-cap-"]').filter({ hasText: /\+\d/ }).count();
    expect(withRest, "nessun gruppo dichiara quanto resta").toBeGreaterThan(0);

    // (c) THE INVARIANT THE WHOLE DESIGN RESTS ON: a query that matches no
    // catalogue entry must NOT mount the panel — while the board stays narrowed
    // on that same text. A panel saying "nothing found" over a board that DID
    // answer is a lie the user reads before they read the board.
    await input.fill("zzzqqqx");
    await expect(page.getByRole("option")).toHaveCount(0, { timeout: 10000 });
    await expect(input, "il testo deve restare a filtrare la board").toHaveValue("zzzqqqx");

    // (d) And a query that DOES match lifts the cap and offers the row.
    await input.fill("visib");
    await expect(page.getByRole("option", { name: "visibile", exact: true })).toBeVisible({ timeout: 10000 });
  });
});
