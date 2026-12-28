/**
 * NO "+" ON THE TOP ROW OF A PROJECT WHEN THE TABS ARE AT THE SIDE.
 *
 * Asked on 25/11 ("do we still need the + there?"): the project's row in the
 * column already adds into the project (DESIGN.md, «Approvato, non toccare»).
 * The defect has been reported before, so every state the top row of a project
 * can be in is walked here: column open, column closed, divided in two cells,
 * and a project with nothing in it (its own bar stays, without the "+").
 *
 * The title of a loose chat is NOT covered: its "+" is meant to be there
 * (TABROW-01).
 *
 * @covers SPLIT-03
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
const storage = (tabsPosition: "side" | "top") => ({
  cookies: [],
  origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition }) }] }],
});
test.use({ viewport: { width: 1440, height: 900 } });

/** The content's top rows: the cell's title row and a project window's own bar. */
const TOP_ROWS = "#main-content .pane-chrome-bar";

/**
 * Every "+" command on the content's top rows. By test id AND by glyph: a new
 * button that draws the plus without reusing `NewTabButton` is the same defect.
 * The icon of an empty tab is a plus too (NEWTAB), and it is not a command.
 */
async function topRowPluses(page: Page): Promise<string[]> {
  return page.locator(TOP_ROWS).evaluateAll((rows) => rows.flatMap((row) =>
    [...row.querySelectorAll<HTMLElement>('[data-testid="new-tab-button"], svg.lucide-plus')]
      .filter((el) => !el.closest('[data-testid="new-tab-icon"]'))
      .map((el) => el.closest("button") ?? el)
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => el.getAttribute("aria-label") ?? el.outerHTML.slice(0, 120))));
}

/** Opens the project from the column and waits for its window. */
async function openProject(page: Page, name: string): Promise<void> {
  await goToApp(page);
  await projectRow(page, name).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
}

let scratch = "";
let fullPath = "";
let emptyPath = "";
const FULL = "plus-full-project";
const EMPTY = "plus-empty-project";
const CHATS = ["First chat of the project", "Second chat of the project"];
const made: string[] = [];

test.beforeAll(async ({ request }) => {
  scratch = canonicalTmpDir("e2e-topbar-plus");
  fullPath = join(scratch, FULL);
  emptyPath = join(scratch, EMPTY);
  mkdirSync(fullPath, { recursive: true });
  mkdirSync(emptyPath, { recursive: true });
  for (const name of CHATS) {
    made.push((await createTopic(request, name, { projectPath: fullPath, provider: "claude-code" })).id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of made) await deleteTopic(request, id).catch(() => {});
  if (scratch) removeTmpDir(scratch);
});

test.describe("tabs at the side", () => {
  test.use({ storageState: storage("side") });

  test("a project's top row has no + with the column open, closed, or divided", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "SPLIT-03" });
    await resetPaneStore(request, []);
    await seedProjectPane(request, fullPath);
    await seedProjectInnerChats(request, fullPath, made);
    await openProject(page, FULL);

    const tools = page.getByTestId("title-project-tools");
    await expect(tools.getByTestId("project-card")).toBeVisible({ timeout: 15_000 });
    const rows = page.locator('[role="treeitem"]');
    await rows.and(page.locator(`[aria-label="${CHATS[0]}"]`)).click();
    await expect(page.getByTestId("project-window").locator("textarea:visible")).toHaveCount(1, { timeout: 10_000 });

    // Both states of the project's column: whichever it starts in, then the other.
    const card = tools.getByTestId("project-card");
    const first = await card.getAttribute("aria-expanded");
    expect(await topRowPluses(page), `column expanded=${first}`).toEqual([]);
    await card.click();
    await expect(card).not.toHaveAttribute("aria-expanded", first ?? "");
    expect(await topRowPluses(page), `column expanded!=${first}`).toEqual([]);

    await rows.and(page.locator(`[aria-label="${CHATS[1]}"]`)).click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
    await page.getByRole("menuitem", { name: /^(Apri a destra|Open on the right|Dividi a destra|Split right)$/ }).click();
    await expect(page.getByTestId("project-window").locator("textarea:visible")).toHaveCount(2, { timeout: 10_000 });
    expect(await topRowPluses(page), "divided in two cells").toEqual([]);
  });

  test("an empty project keeps its bar without a +", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "SPLIT-03" });
    await resetPaneStore(request, []);
    await seedProjectPane(request, emptyPath);
    await openProject(page, EMPTY);
    await expect(page.getByTestId("group-layout-empty")).toBeVisible({ timeout: 15_000 });
    expect(await topRowPluses(page)).toEqual([]);
  });
});

// The control: with the tabs on top the same reading finds the strip's "+", so
// an empty list above means no "+", not a selector that stopped matching.
test.describe("tabs on top", () => {
  test.use({ storageState: storage("top") });

  test("the strip's + is found by the same reading", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "SPLIT-03" });
    await resetPaneStore(request, []);
    await seedProjectPane(request, fullPath);
    await seedProjectInnerChats(request, fullPath, made);
    // The seeded project is a tab of the strip here, already in front.
    await goToApp(page);
    await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await topRowPluses(page)).length, { timeout: 15_000 }).toBeGreaterThan(0);
  });
});
