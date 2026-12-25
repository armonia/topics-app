/**
 * The title of a card half written is never lost and never goes over another one
 * by itself (WINDOW-08).
 *
 * @covers WINDOW-08
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { deleteTask } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { shot } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const SITE = canonicalTmpDir("e2e-card-title");
const WAS = "Rifare la scheda prodotto";
const MINE = "Rifare la scheda prodotto e le foto";
const THEIRS = "Scheda prodotto: testi e prezzi";
let board = "";
let id = "";
let url = "";

test.beforeEach(async ({ request }) => {
  board = boardIdFor(SITE);
  await ensureBoardProject(request, board);
  const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: WAS, status: "backlog" } });
  expect(made.ok(), await made.text()).toBe(true);
  id = ((await made.json()) as { id: string }).id;
  url = `${E2E_BASE}/api/boards/${board}/tasks/${id}`;
});
test.afterEach(({ request }) => deleteTask(request, board, id));
test.afterAll(() => removeTmpDir(SITE));

const card = (page: Page) => page.getByTestId("task-detail-drawer");
const field = (page: Page) => card(page).getByTestId("task-brief-header").locator("textarea");
const heading = (page: Page) => card(page).getByTitle("Clicca per modificare il titolo").first();
const onServer = async (page: Page) => ((await (await page.request.get(url)).json()) as { task: { text: string } }).task.text;

async function open(page: Page, title = WAS) {
  await goToApp(page);
  await page.getByTestId("sidebar-board-generale").click();
  await page.getByTestId("kanban-board").getByText(title).first().click({ timeout: 15_000 });
  await expect(heading(page).or(field(page))).toBeVisible({ timeout: 15_000 });
}
async function write(page: Page) {
  await heading(page).click();
  await field(page).fill(MINE);
}

test("taken up again after someone changed the title: leaving the field does not save over it", async ({ context, request }) => {
  const first = await context.newPage();
  await open(first);
  await write(first);
  const next = await context.newPage();
  await goToApp(next);
  await first.close();
  expect((await request.patch(url, { data: { text: THEIRS } })).ok()).toBe(true);

  await open(next, THEIRS);
  await expect(field(next)).toHaveValue(MINE);
  const written: string[] = [];
  next.on("request", (r) => { if (r.method() === "PATCH" && r.url().endsWith(id)) written.push(r.postData() ?? ""); });
  await field(next).click();
  await card(next).getByTestId("task-session-column").click({ position: { x: 20, y: 200 } });
  // Said, and nothing written: both titles are still there.
  await expect(card(next).getByTestId("task-title-changed").or(heading(next)).first()).toBeVisible();
  expect(written).toEqual([]);
  await expect(card(next).getByTestId("task-title-changed")).toContainText(THEIRS);
  await expect(field(next)).toHaveValue(MINE);
  expect(await onServer(next)).toBe(THEIRS);
  for (const width of [1440, 768, 375]) {
    await next.setViewportSize({ width, height: 900 });
    await expect(card(next).getByRole("button", { name: "Salva il mio" })).toBeInViewport();
    await shot(next, `title-changed-${width}`);
  }

  await card(next).getByRole("button", { name: "Salva il mio" }).click();
  await expect.poll(() => onServer(next)).toBe(MINE);
  await expect(heading(next)).toHaveText(MINE);
});

test("the title someone else wrote can be kept with a click", async ({ page, request }) => {
  await open(page);
  await write(page);
  expect((await request.patch(url, { data: { text: THEIRS } })).ok()).toBe(true);
  await card(page).getByRole("button", { name: "Tieni quello nuovo" }).click();
  await expect(heading(page)).toHaveText(THEIRS);
  expect(await onServer(page)).toBe(THEIRS);
  await heading(page).click();
  await expect(field(page)).toHaveValue(THEIRS);
});

test("after a save that failed, the title goes on from what was typed", async ({ page }) => {
  await open(page);
  let failures = 0;
  await page.route(`**/tasks/${id}`, async (route) => {
    if (route.request().method() !== "PATCH" || failures > 0) return route.fallback();
    failures++;
    return route.fulfill({ status: 500, json: { error: "boom" } });
  });
  await write(page);
  await field(page).press("Enter");
  await expect.poll(() => failures).toBe(1);
  // Under the pointer the tooltip takes the `title` this test looks for.
  await page.mouse.move(700, 600);
  await expect(heading(page)).toHaveText(WAS);
  await heading(page).click();
  await expect(field(page)).toHaveValue(MINE);
  await field(page).press("Enter");
  await expect.poll(() => onServer(page)).toBe(MINE);
  await page.mouse.move(700, 600);
  await expect(heading(page)).toHaveText(MINE);
});

test("a card closed while its title is being saved does not open in edit in another window", async ({ context }) => {
  const other = await context.newPage();
  await open(other);
  const first = await context.newPage();
  await open(first);
  let release = () => {};
  const held = new Promise<void>((go) => { release = go; });
  let asked = false;
  await first.route(`**/tasks/${id}`, async (route) => {
    if (route.request().method() === "PATCH") { asked = true; await held; }
    return route.fallback();
  });
  // Every moment counts, not only the one a poll happens to see.
  await other.evaluate(() => {
    const w = window as unknown as { edits: number };
    w.edits = 0;
    new MutationObserver(() => { if (document.querySelector('[data-testid="task-brief-header"] textarea')) w.edits++; }).observe(document.body, { childList: true, subtree: true });
  });
  await write(first);
  await field(first).press("Enter");
  await expect.poll(() => asked).toBe(true);
  await first.keyboard.press("Escape");
  await expect(card(first)).toHaveCount(0);
  // Time for the other window to take it, had it been let go of.
  await other.evaluate(() => new Promise((done) => setTimeout(done, 1_000)));
  release();
  await expect.poll(() => onServer(other)).toBe(MINE);
  await expect(heading(other)).toHaveText(MINE, { timeout: 15_000 });
  expect(await other.evaluate(() => (window as unknown as { edits: number }).edits)).toBe(0);
});

/** A key pressed while a character is being chosen: Chromium sends it with the
 *  flag on, WebKit after the end of the composition, with only the code 229. */
const composing = (at: Locator, key: string) => at.evaluate((el, k) => {
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
}, key);

test("choosing a character with Enter does not save the title, nor does Escape throw it away", async ({ page }) => {
  await open(page);
  const written: string[] = [];
  page.on("request", (r) => { if (r.method() === "PATCH" && r.url().endsWith(id)) written.push(r.postData() ?? ""); });
  await write(page);
  await composing(field(page), "Enter");
  await expect(field(page)).toHaveValue(MINE);
  await composing(field(page), "Escape");
  await expect(field(page)).toHaveValue(MINE);
  expect(written).toEqual([]);
  await field(page).press("Enter");
  await expect.poll(() => onServer(page)).toBe(MINE);
  expect(written).toHaveLength(1);
});

test("choosing a character with Enter does not add the subtask", async ({ page }) => {
  await open(page);
  const added: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && /\/tasks$/.test(new URL(r.url()).pathname)) added.push(r.postData() ?? ""); });
  await card(page).getByTestId("task-options-menu").click();
  await page.getByRole("menuitem", { name: /sottotask/i }).click();
  const sub = card(page).getByPlaceholder(/sottotask/i);
  await sub.fill("Scrivere i testi");
  await composing(sub, "Enter");
  await expect(sub).toHaveValue("Scrivere i testi");
  await expect(sub).toBeEnabled();
  expect(added).toEqual([]);
  await sub.press("Enter");
  await expect.poll(() => added.length).toBe(1);
  await expect(sub).toHaveValue("");
});
