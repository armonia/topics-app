/**
 * The panels that used to place themselves by hand, on the app's `Menu`; the
 * choices, on the house's `Select` and `SuggestField`; and the empty panes in the
 * app's language. The screens of the design-system gate (four widths, light and
 * dark) are written to `test-results/visual-proof/`, which the CI uploads.
 *
 * @covers MENU-04
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { FileExplorerPage } from "./fixtures/file-explorer.fixture";
import { canonicalTmpRoot, cleanupFileProject, removeTmpDir, seedFileProject, type FileProject } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { closeBoardSheet, openBoardSheet } from "./helpers/board-sheet";
import { projectIdForPath } from "../../shared/board";

hermetic(test);

const NAME = "Preparare il preventivo";
const topics: string[] = [];

test.beforeAll(async ({ request }) => { topics.push((await createTopic(request, NAME, { provider: "claude-code" })).id); });
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-04" });
  await resetPaneStore(request, topics);
});

const SHOTS = "test-results/visual-proof";
const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/menu-kit-${name}.png`, animations: "disabled" });
};
const WIDTHS = [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const;
/** An empty chat centres its composer once its messages have answered. */
async function settledComposer(page: Page): Promise<Locator> {
  const field = page.getByRole("textbox", { name: /Campo del messaggio/ }).first();
  await expect(field).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Comincia una conversazione").first()).toBeVisible({ timeout: 15_000 });
  let last = -1;
  await expect.poll(async () => {
    const y = Math.round((await field.boundingBox())!.y);
    const still = y === last;
    last = y;
    return still;
  }, { intervals: [250] }).toBe(true);
  return field;
}
/**
 * One surface at the four widths, light and dark. A new width can remount the
 * pane and close it: `open` opens it again, as a person would.
 */
async function screens(page: Page, name: string, surface: Locator, open: () => Promise<void>, { reopen = false } = {}) {
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [width, height] of WIDTHS) {
      // A list inside another panel does not follow that panel when the window changes: open it at this width.
      if (reopen && (await surface.isVisible())) await page.keyboard.press("Escape");
      await page.setViewportSize({ width, height });
      await expect(async () => {
        if (!(await surface.isVisible())) await open();
        await expect(surface).toBeVisible({ timeout: 2_000 });
        expect(await insideWindow(surface), `${name} inside the window at ${width}px`).toBe(true);
      }).toPass({ timeout: 40_000 });
      await shot(page, `${name}-${width}-${theme}`);
    }
  }
}
const layoutWidth = (l: Locator) => l.evaluate((el) => (el as HTMLElement).offsetWidth);
const insideWindow = (l: Locator) => l.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
});

for (const width of [1440, 375]) {
  test(`MENU-04b: the list a field drives stays by its field, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await goToApp(page);
    if (width < 768) await page.getByRole("treeitem", { name: NAME }).click();
    const field = await settledComposer(page);
    await field.click();
    await field.pressSequentially("/");
    const list = page.getByTestId("slash-menu");
    await expect(list).toBeVisible();
    // As wide as the form it completes, above it, and never a sheet over it.
    const form = page.locator("form").filter({ has: field });
    await expect.poll(async () => Math.abs((await layoutWidth(list)) - (await form.boundingBox())!.width)).toBeLessThanOrEqual(2);
    expect((await list.boundingBox())!.y + (await list.boundingBox())!.height).toBeLessThanOrEqual((await field.boundingBox())!.y);
    expect(await insideWindow(list)).toBe(true);
    await expect(field).toBeFocused();
    await shot(page, `comandi-${width}`);
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(field).toBeFocused();
  });
}

test("MENU-04c: the welcome is in the app's language", async ({ page, request }) => {
  await resetPaneStore(request, []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const welcome = page.getByTestId("grid-welcome");
  await expect(welcome).toContainText("Ti diamo il benvenuto in Topics", { timeout: 15_000 });
  await expect(welcome).toContainText("Scegli un topic per iniziare");
  await shot(page, "benvenuto-1440");
});

test("MENU-04d: whose device it is, picked from the house's select", async ({ page }) => {
  const approved: unknown[] = [];
  await page.route("**/api/auth/pair/pending", (r) => r.fulfill({ json: { requests: [{ id: "r1", name: "iPhone", code: "123456" }] } }));
  await page.route("**/api/auth/devices", (r) => r.fulfill({ json: { devices: [], people: [
    { id: "p1", name: "Anna Verdi", owner: false, isOwner: false, role: "guest" }, { id: "p2", name: "Luca Neri", owner: false, isOwner: false, role: "guest" }] } }));
  await page.route("**/api/auth/pair/approve", (r) => { approved.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true } }); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const card = page.getByTestId("pair-request-card");
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "Altra persona" }).click();
  const pick = card.getByRole("combobox", { name: "Scegli una persona esistente" });
  await expect(pick).toBeFocused();
  await pick.click();
  const list = page.getByRole("listbox", { name: "Scegli una persona esistente" });
  await expect(list).toBeVisible();
  expect(await insideWindow(list)).toBe(true);
  await shot(page, "di-chi-e-1440");
  await list.getByRole("option", { name: "Luca Neri" }).click();
  await expect(pick).toContainText("Luca Neri");
  await card.getByTestId("pair-approve-guest").click();
  await expect.poll(() => JSON.stringify(approved)).toContain("p2");
});

test("MENU-04e: the level of an access, picked inside the share panel", async ({ page, request }) => {
  test.setTimeout(180_000);
  const created = await request.post(`${E2E_BASE}/api/boards/_none/tasks`, { data: { text: "Rivedere il preventivo" } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const task = (await created.json()) as { id: string; projectId?: string };
  const saved: Array<{ level?: string }> = [];
  await page.route("**/api/auth/shares**", (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: { shares: [{ subjectType: "person", subjectId: "p1", name: "Anna Verdi", sharedAt: 1, level: "read" }] } });
    saved.push(r.request().postDataJSON() as { level?: string });
    return r.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/auth/subjects", (r) => r.fulfill({ json: { subjects: [] } }));
  await page.route("**/api/auth/share-links**", (r) => r.fulfill({ json: { links: [] } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  try {
    await page.goto(`/task/${task.id}`);
    await page.getByTestId("share-control").first().click({ timeout: 20_000 });
    const panel = page.getByTestId("share-panel");
    await expect(panel).toBeVisible();
    await panel.getByRole("combobox", { name: "Livello di accesso per Anna Verdi" }).click();
    const list = page.getByRole("listbox", { name: "Livello di accesso per Anna Verdi" });
    await expect(list).toBeVisible();
    await shot(page, "livello-1440");
    await list.getByRole("option").last().click();
    await expect.poll(() => saved.at(-1)?.level).toBe("edit");
    await expect(panel, "choosing a level does not close the panel").toBeVisible();

    const open = async () => {
      if (!(await panel.isVisible())) await page.getByTestId("share-control").locator("visible=true").first().click({ timeout: 5_000 });
      await panel.getByRole("combobox", { name: "Livello di accesso per Anna Verdi" }).click({ timeout: 5_000 });
    };
    await screens(page, "permessi", list, open, { reopen: true });

    // On the phone the choice covers the share sheet: it names itself and goes back.
    // Closed first: a list left open over the resize goes away with the panel that is drawn again.
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(async () => {
      if (!(await list.isVisible())) await open();
      await expect(list).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 40_000 });
    const back = page.getByTestId("level-back");
    await expect(back).toContainText("Livello di accesso per Anna Verdi");
    await back.click();
    await expect(list).toHaveCount(0);
    await expect(panel, "back returns to the share sheet").toBeVisible();
  } finally {
    await request.delete(`${E2E_BASE}/api/boards/_none/tasks/${task.id}`).catch(() => {});
  }
});

test.describe("MENU-04f: git's branches", () => {
  test.describe.configure({ timeout: 180_000 });
  let project: FileProject | undefined;
  test.beforeAll(async ({ request }) => { project = await seedFileProject(request, "menukit"); });
  test.beforeEach(async ({ request }) => { if (project) await resetPaneStore(request, [project.topicId]); });
  test.afterAll(async ({ request }) => { await cleanupFileProject(request, project); });

  /** The branch button of the project's column, the column opened first where it is a drawer. */
  async function openBranches(page: Page) {
    const git = page.getByTestId("git-changes").locator("visible=true").first();
    if (!(await git.isVisible())) await page.getByTestId("project-rail-button").and(page.getByTitle(/git/i)).locator("visible=true").first().click({ timeout: 5_000 });
    const head = git.getByTestId("project-sidebar-git");
    if ((await head.getAttribute("aria-expanded", { timeout: 5_000 })) !== "true") await head.getByText("Git", { exact: true }).click();
    await git.getByTestId("git-branch-button").click({ timeout: 5_000 });
  }

  test("the git panel speaks the app's language, at the four widths", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const explorer = new FileExplorerPage(page);
    await explorer.gotoProject(project!.tmpDir, project!.topicName);
    await expect(explorer.fileTree).toBeVisible({ timeout: 15_000 });
    const panel = page.getByTestId("git-changes").locator("visible=true").first();
    const open = async () => {
      if (!(await panel.isVisible())) {
        const rail = page.getByTestId("project-rail-button");
        await rail.and(page.getByLabel(/git/i)).or(rail.and(page.getByTitle(/git/i))).locator("visible=true").first().click({ timeout: 5_000 });
      }
      const head = panel.getByTestId("project-sidebar-git");
      if ((await head.getAttribute("aria-expanded", { timeout: 5_000 })) !== "true") await head.getByText("Git", { exact: true }).click();
    };
    await open();
    await expect(panel.getByRole("button", { name: /^Modifiche \(\d+\)/ })).toBeVisible();
    await expect(panel.getByRole("textbox").first()).toHaveAttribute("placeholder", /^Messaggio/);
    await screens(page, "git", panel, open);
  });

  for (const width of [1440, 375]) {
    test(`the branches open from the kit, at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const explorer = new FileExplorerPage(page);
      await explorer.gotoProject(project!.tmpDir, project!.topicName);
      await expect(explorer.fileTree).toBeVisible({ timeout: 15_000 });
      await page.setViewportSize({ width, height: 900 });
      const menu = page.getByTestId("git-branch-popover");
      await expect(async () => {
        if (!(await menu.isVisible())) await openBranches(page);
        await expect(menu).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 40_000 });
      await expect(menu).toContainText(/Locali \(\d+\)/);
      expect(await insideWindow(menu)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      if (width === 1440) await screens(page, "branches", menu, () => openBranches(page));
    });
  }
});

test.describe("MENU-04g: the group of a new goal, proposed by the app's own list", () => {
  test.describe.configure({ timeout: 180_000 });
  const path = `${canonicalTmpRoot()}/e2e-menukit-goal-${Date.now()}`;
  const projectId = projectIdForPath(path);
  let topicId: string | null = null;

  test.beforeAll(async ({ request }) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(`${path}/package.json`, JSON.stringify({ name: "e2e-menukit-goal" }));
    topicId = (await createTopic(request, "E2E-Menu-Goal", { projectPath: path })).id;
    for (const name of ["Server", "Schermate"]) {
      const res = await request.post(`${E2E_BASE}/api/plan/areas`, { data: { projectId, name } });
      expect(res.ok(), await res.text()).toBeTruthy();
    }
  });
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, []);
    await resetProjectPanes(request, path);
    await seedProjectPane(request, path);
  });
  test.afterAll(async ({ request }) => {
    await cleanupAll(request, { topics: topicId ? [topicId] : [] });
    removeTmpDir(path);
  });

  async function openBoard(page: Page) {
    const section = page.getByRole("button", { name: /sezione Progetti/ });
    if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
    await projectRow(page, new RegExp(basename(path))).click();
    await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
    await (await openAddMenuItem(page)).click();
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
  }
  async function openList(page: Page) {
    const field = page.getByTestId("goal-new-group");
    if (!(await field.isVisible())) {
      await openBoardSheet(page);
      await page.getByTestId("board-group-by").click({ timeout: 5_000 });
      await page.getByTestId("goal-menu-new").click({ timeout: 5_000 });
      // On a phone the sheet of the board's controls stays up over the form it opened.
      await closeBoardSheet(page);
    }
    await field.click({ timeout: 5_000 });
  }

  for (const width of [1440, 375]) {
    test(`the arrows pick a group and Escape closes the list first, at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(E2E_BASE);
      await openBoard(page);
      await page.setViewportSize({ width, height: 900 });
      const list = page.getByTestId("suggest-list");
      const field = page.getByTestId("goal-new-group");
      await expect(async () => {
        await openList(page);
        await expect(list).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 40_000 });
      await expect(field).toBeFocused();
      await expect(field).toHaveAttribute("aria-expanded", "true");
      await expect(list.getByRole("option")).toHaveCount(2);
      await expect.poll(async () => Math.abs((await layoutWidth(list)) - (await layoutWidth(field)))).toBeLessThanOrEqual(2);
      expect(await insideWindow(list)).toBe(true);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(field).not.toHaveValue("");
      await expect(list).toHaveCount(0);
      await expect(page.getByTestId("goal-new-create"), "Enter picked, it did not create").toBeVisible();
      await field.fill("s");
      await expect(list).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(list).toHaveCount(0);
      await expect(field, "the first Escape closes the list only").toBeFocused();
      if (width === 1440) {
        await field.fill("");
        await screens(page, "goal-group", list, () => openList(page));
      }
    });
  }
});

test("MENU-04h: the command list at the four widths", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const field = () => page.getByRole("textbox", { name: /Campo del messaggio/ }).locator("visible=true").first();
  const list = page.getByTestId("slash-menu");
  const open = async () => {
    if (!(await field().isVisible())) await page.getByRole("treeitem", { name: NAME }).click({ timeout: 5_000 });
    await field().fill("", { timeout: 5_000 });
    await field().pressSequentially("/");
  };
  await settledComposer(page);
  await screens(page, "commands", list, open);
});
