/**
 * «NOW» NEVER SAYS THAT NOTHING WAITS OVER A ROW OF CARDS THAT WAIT.
 *
 * A day with no question and nothing to decide, and cards delivered with a
 * question for the person: the box used to say that nothing waits right above
 * the row that says two cards do. The number is the Board tile's, and the words of an
 * empty box come only when that number was read and is none.
 *
 * @covers AGENTS-NOW-01
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openAgentsPlace } from "./helpers/agents-door";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 90_000 });

const ROOT = `${canonicalTmpRoot()}/e2e-now-cards-${Date.now().toString(36)}`;
const NOTHING = "Niente aspetta te.";
let boardId = "";
const cards: string[] = [];

test.beforeAll(async ({ request }) => {
  mkdirSync(ROOT, { recursive: true });
  const project = await request.post(`${E2E_BASE}/api/projects`, { data: { name: "Sito Orchidea", slug: `now-cards-${Date.now()}`, path: ROOT } });
  expect(project.ok(), await project.text()).toBe(true);
  boardId = ((await (await request.get(`${E2E_BASE}/api/all-boards/projects`)).json()) as { projects: Array<{ projectId: string; name: string }> }).projects.find((p) => p.name === "Sito Orchidea")!.projectId;
  for (const [text, ask] of [["Logo della testata", "Quale dei due loghi uso?"], ["Prezzi di gennaio", "Alzo i prezzi del 5%?"]]) {
    const made = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text, status: "todo" } });
    expect(made.ok(), await made.text()).toBe(true);
    cards.push((await made.json() as { id: string }).id);
    const delivered = await request.patch(`${E2E_BASE}/api/boards/${boardId}/tasks/${cards.at(-1)}`, { data: { status: "review", human_ask: ask, human_ask_class: "decision" } });
    expect(delivered.ok(), await delivered.text()).toBe(true);
  }
});
test.afterAll(async ({ request }) => {
  for (const id of cards) await request.delete(`${E2E_BASE}/api/boards/${boardId}/tasks/${id}`).catch(() => {});
  removeTmpDir(ROOT);
});

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`only cards wait: the box says how many, and nothing else: ${width}`, async ({ page }) => {
    await resetPaneStore(page.request, []);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route((url) => url.pathname === "/api/scheduled-jobs", (r) => r.fulfill({ json: { jobs: [] } }));
    // The cards arrive late: until they do, «nothing» is not known.
    let arrived = () => {};
    const late = new Promise<void>((done) => { arrived = done; });
    await page.route((url) => url.pathname === "/api/all-boards/tasks", async (r) => { await late; await r.continue(); });
    await goToApp(page);
    const waits = (await openAgentsPlace(page, "now")).getByTestId("now-waits");
    // Opened from the column, then as narrow as a phone.
    await page.setViewportSize({ width, height });
    await expect(waits).toHaveAttribute("data-read", "reading", { timeout: 20_000 });
    await expect(waits).not.toContainText(NOTHING);
    arrived();
    await expect(waits).toHaveAttribute("data-read", "ok", { timeout: 20_000 });
    await expect(waits.getByTestId("now-cards")).toHaveText("2 card aspettano te");
    await expect(waits).toHaveAttribute("data-count", "0");
    await expect(waits).not.toContainText(NOTHING);
    // One row in the box (the first div is its heading), with no line drawn over it.
    expect(await waits.locator("> div").last().locator("> *").count()).toBe(1);
    expect(await waits.locator("> div > ul").evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("0px");
    await page.screenshot({ path: test.info().outputPath(`only-cards-${width}.png`) });
  });
}

test("no card waits either: now it says so", async ({ page, request }) => {
  for (const id of cards) expect((await request.patch(`${E2E_BASE}/api/boards/${boardId}/tasks/${id}`, { data: { status: "todo" } })).ok()).toBe(true);
  await resetPaneStore(request, []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route((url) => url.pathname === "/api/scheduled-jobs", (r) => r.fulfill({ json: { jobs: [] } }));
  await goToApp(page);
  const waits = (await openAgentsPlace(page, "now")).getByTestId("now-waits");
  await expect(waits).toHaveAttribute("data-read", "ok", { timeout: 20_000 });
  await expect(waits).toContainText(NOTHING);
  await expect(waits.getByTestId("now-cards")).toHaveCount(0);
});
