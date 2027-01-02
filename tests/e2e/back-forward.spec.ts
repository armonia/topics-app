/**
 * NAV-TRAIL: back and forward through the tabs this window showed, from the
 * two arrows of the column's header, from ⌘[ and ⌘], and from the phone's title.
 *
 * @covers NAV-TRAIL-01, NAV-TRAIL-02
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { MAC, closeAsked, dragRow, openAsked, openWindow, rowOf, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ locale: "it-IT", viewport: { width: 1440, height: 900 } });

const NAMES = ["Nuvola più realistica", "Menu: larghezze uguali", "Rifinire la landing"];
let ids: string[] = [];

test.beforeEach(async ({ request }) => {
  ids = [];
  for (const name of NAMES) ids.push((await createTopic(request, name)).id);
  await resetPaneStore(request, ids);
});
test.afterEach(async ({ request }) => {
  for (const id of ids) await deleteTopic(request, id).catch(() => {});
});

const back = (page: Page) => page.getByTestId("nav-back").locator("visible=true");
const forward = (page: Page) => page.getByTestId("nav-forward").locator("visible=true");
const tab = (page: Page, id: string) => page.locator(`[data-testid^="pane-tab-"][data-pane-id="${id}"]`).locator("visible=true").first();
const front = (page: Page, id: string) => expect(tab(page, id)).toHaveAttribute("data-focused", "true", { timeout: 10_000 });
async function visit(page: Page, ...list: string[]) {
  for (const id of list) {
    // The tab already in front is a place reached: a click on it writes its path (TABSHEET-01).
    if ((await tab(page, id).getAttribute("data-focused")) !== "true") await tab(page, id).click();
    await front(page, id);
  }
}
const boxes = (page: Page) => page.evaluate(() => Object.fromEntries(["sidebar-collapse", "inbox-button", "nav-back", "nav-forward", "new-tab-button"].map((id) => {
  const r = document.querySelector(`.sidebar-header [data-testid="${id}"]`)!.getBoundingClientRect();
  return [id, [r.x, r.y, r.width, r.height].map((n) => Math.round(n))];
})));

test("nothing visited: two arrows dim in their place; one that lights up moves nothing", async ({ page }) => {
  await goToApp(page);
  await expect(back(page)).toBeDisabled();
  await expect(forward(page)).toBeDisabled();
  await expect(page.locator('.sidebar-header [aria-label*="command palette"]'), "the magnifier is the field now").toHaveCount(0);
  const dim = await boxes(page);
  expect(dim["nav-back"].slice(2)).toEqual([28, 34]);
  expect(dim["nav-forward"][0]).toBe(dim["nav-back"][0] + 28);
  await visit(page, ids[1], ids[0]);
  await back(page).click();
  await expect(forward(page)).toBeEnabled();
  expect(await boxes(page)).toEqual(dim);
});

test("back, forward, by hand and by key; a closed tab is stepped over", async ({ page }) => {
  await goToApp(page);
  await visit(page, ids[0], ids[1], ids[2]);
  await expect(forward(page)).toBeDisabled();
  await back(page).click();
  await front(page, ids[1]);
  await page.keyboard.press("Meta+[");
  await front(page, ids[0]);
  await page.keyboard.press("Meta+]");
  await page.keyboard.press("Meta+]");
  await front(page, ids[2]);
  await tab(page, ids[1]).getByTestId("pane-tab-close").click({ force: true });
  await expect(page.locator(`[role="main"] [data-pane-id="${ids[1]}"]`)).toHaveCount(0, { timeout: 10_000 });
  await back(page).click();
  await front(page, ids[0]);
});

test("the keys work while writing, and the text stays", async ({ page }) => {
  await goToApp(page);
  await visit(page, ids[0], ids[1]);
  const field = page.locator('[data-testid="chat-input-area"] textarea').locator("visible=true");
  await field.fill("a metà frase");
  await page.keyboard.press("Meta+[");
  await front(page, ids[0]);
  await page.keyboard.press("Meta+]");
  await front(page, ids[1]);
  await expect(field).toHaveValue("a metà frase");
});

test("held, or with the right button, an arrow lists where it goes", async ({ page }) => {
  await goToApp(page);
  await visit(page, ids[0], ids[1], ids[2]);
  await back(page).click({ button: "right" });
  const places = page.getByTestId("nav-places").getByTestId("nav-place");
  await expect(places.first()).toHaveText(NAMES[1]);
  await expect(places.nth(1)).toHaveText(NAMES[0]);
  await page.keyboard.press("Escape");
  await expect(places).toHaveCount(0);
  const box = (await back(page).boundingBox())!;
  await page.mouse.move(box.x + 14, box.y + 17);
  await page.mouse.down();
  await expect(places.first()).toBeVisible();
  await page.mouse.up();
  await expect(places.first(), "letting go chooses nothing").toBeVisible();
  await front(page, ids[2]);
  await places.nth(1).click();
  await front(page, ids[0]);
  await expect(forward(page)).toBeEnabled();
});

test("a reload keeps the list", async ({ page }) => {
  await goToApp(page);
  await visit(page, ids[0], ids[1], ids[2]);
  await back(page).click();
  await front(page, ids[1]);
  await page.reload();
  await front(page, ids[1]);
  await expect(forward(page)).toBeEnabled();
  await back(page).click();
  await front(page, ids[0]);
});

test("the tabs of a project are places too, one step each", async ({ page, request }) => {
  const dir = canonicalTmpDir("e2e-back-forward");
  mkdirSync(dir, { recursive: true });
  const files = ["DESIGN.md", "NOTE.md"].map((name) => { writeFileSync(join(dir, name), `# ${name}\n`); return { id: `file:${name}`, type: "file", title: name, filePath: name }; });
  try {
    await resetProjectPanes(request, dir);
    const projectId = await seedProjectPane(request, dir);
    await seedProjectInnerPanes(request, dir, files);
    await goToApp(page);
    await visit(page, ids[0]);
    await tab(page, projectId).click();
    await visit(page, files[0].id, files[1].id);
    await visit(page, ids[1]);
    await back(page).click();
    await front(page, files[1].id);
    await back(page).click();
    await front(page, files[0].id);
    await back(page).click({ button: "right" });
    await expect(page.getByTestId("nav-place").first()).toHaveText(NAMES[0]);
    await page.keyboard.press("Escape");
    await forward(page).click();
    await forward(page).click();
    await front(page, ids[1]);
  } finally {
    await resetProjectPanes(request, dir);
    removeTmpDir(dir);
  }
});

test("a tab taken to another window is stepped over, and is there again when it comes back", async ({ context }) => {
  test.setTimeout(90_000);
  const main = await openWindow(context, "main", {}, MAC);
  await goToApp(main);
  await expect(rowOf(main, NAMES[0])).toBeVisible({ timeout: 15_000 });
  for (const name of [NAMES[0], NAMES[1], NAMES[2]]) { await rowOf(main, name).click(); await front(main, ids[NAMES.indexOf(name)]); }
  await dragRow(main, NAMES[1], { kind: "outside", x: 1200, y: 300 });
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(tabOf(main, ids[1])).toHaveCount(0);
  await back(main).click();
  await front(main, ids[0]);
  await closeAsked(main, torn, spaceId);
  await expect(tabOf(main, ids[1])).toBeAttached();
  await forward(main).click();
  await front(main, ids[1]);
});

/** The pair beside the command that reopens the column: the header's own is still
 *  in the page, cut away with the column. */
const arrowsOutside = (page: Page) => ["nav-back", "nav-forward"].map((id) => page.locator(`#main-content [data-testid="${id}"]`).locator("visible=true"));

test("with the column closed the arrows are beside the command that reopens it", async ({ page }) => {
  await goToApp(page);
  await visit(page, ids[0], ids[1]);
  await page.getByTestId("sidebar-collapse").click();
  const reopen = page.getByTestId("sidebar-reopen").locator("visible=true").first();
  await expect(reopen).toBeVisible();
  const [before, after] = arrowsOutside(page);
  const [a, b, c, first] = await Promise.all([reopen, before, after, tab(page, ids[1])].map(async (l) => (await l.boundingBox())!));
  expect(Math.round(b.x - (a.x + a.width))).toBe(6);
  expect(Math.round(c.x - b.x)).toBe(28);
  expect(first.x, "no tab under the arrows").toBeGreaterThanOrEqual(c.x + c.width);
  await before.click();
  await front(page, ids[0]);
  await expect(before).toBeDisabled();
  await expect(before, "it goes dim, it does not go away").toBeVisible();
  await after.click();
  await front(page, ids[1]);
});

test("a torn-off window has the arrows from the start", async ({ context }) => {
  test.setTimeout(90_000);
  const main = await openWindow(context, "main", {}, MAC);
  await goToApp(main);
  await expect(rowOf(main, NAMES[0])).toBeVisible({ timeout: 15_000 });
  await dragRow(main, NAMES[1], { kind: "outside", x: 1200, y: 300 });
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, ids[1]).first()).toBeAttached({ timeout: 15_000 });
  for (const arrow of arrowsOutside(torn)) await expect(arrow).toBeInViewport({ ratio: 1 });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  test("the title holds back alone, as big as a finger", async ({ page }) => {
    await goToApp(page);
    const list = page.locator('[data-sidebar][data-drawer="open"]');
    const title = page.getByTestId("mobile-pane-title-text").locator("visible=true");
    for (const [i, name] of NAMES.slice(0, 2).entries()) {
      if (i > 0) await page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first().tap();
      await list.getByText(name, { exact: true }).first().tap();
      await expect(title).toHaveText(name);
    }
    await expect(forward(page)).toHaveCount(0);
    const box = (await back(page).boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await back(page).tap();
    await expect(title).toHaveText(NAMES[0]);
    await expect(back(page)).toBeDisabled();
  });
});
