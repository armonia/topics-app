/**
 * Tabs as wide as their names, and a project's numbers on its tab.
 *
 * @covers LAYOUT-TABS-01
 * @covers LAYOUT-TABS-02
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { boardIdForPath } from "../../client/src/lib/board";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants them.
const SHOTS = "test-results/visual-proof";
const NAMES = ["Ok", "Revisione prezzi", "Migrazione del database clienti"];
const LONG = Array.from({ length: 11 }, (_, i) => `Conversazione numero ${i + 1} sul rilascio`);

let dir = "";
let project = "";
const chats: string[] = [];

test.beforeAll(async ({ request }) => {
  mkdirSync(SHOTS, { recursive: true });
  dir = canonicalTmpDir("e2e-tabs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/package.json`, JSON.stringify({ name: "e2e-tabs", scripts: { dev: "sleep 120" } }));
  writeFileSync(`${dir}/note.md`, "one\n");
  initGitRepo(dir);
  writeFileSync(`${dir}/note.md`, "two\n");
  project = `project:${encodeURIComponent(dir)}`;
  for (const name of [...NAMES, ...LONG]) {
    chats.push((await createTopic(request, name)).id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of chats) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(dir);
});

/** The app bar with these tabs, the first chat in front. */
async function open(page: Page, ids: string[]) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await resetPaneStore(page.request, ids);
  await page.goto("/");
  const bar = page.getByTestId("panel-tab-bar").first();
  await expect(bar.locator("[data-pane-id]")).toHaveCount(ids.length, { timeout: 15_000 });
  await bar.locator(`[data-pane-id="${chats[0]}"]`).click();
  return bar;
}

const widths = (bar: ReturnType<Page["locator"]>) =>
  bar.locator("[data-pane-id]").evaluateAll((tabs) => tabs.map((t) => Math.round(t.getBoundingClientRect().width)));

test("three names give three widths, none cut, and hovering moves nothing", async ({ page }) => {
  const bar = await open(page, chats.slice(0, 3));
  await expect.poll(async () => new Set(await widths(bar)).size).toBe(3);
  await expect.poll(() => bar.getByTestId("pane-tab-label").evaluateAll((labels) =>
    labels.filter((l) => l.scrollWidth > l.clientWidth + 1).map((l) => l.textContent),
  )).toEqual([]);
  const before = await widths(bar);
  for (const id of chats.slice(0, 3)) {
    await bar.locator(`[data-pane-id="${id}"]`).hover();
    await expect.poll(() => widths(bar)).toEqual(before);
  }
});

test("the project numbers show with two tabs and not with twelve", async ({ page }) => {
  const two = await open(page, [chats[0]!, project]);
  await expect(two.getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
  await expect(two.getByTestId("tab-project-number-git")).toHaveAttribute("title", /1/);

  // A click on a number opens its place: here the changes, in the project's column.
  await two.getByTestId("tab-project-number-git").click();
  await expect(page.getByTestId("project-sidebar-git-section").getByText("note.md")).toBeVisible({ timeout: 15_000 });

  // The first chat stays in the list: a second load keeps the tabs of the first.
  const twelve = await open(page, [chats[0]!, ...chats.slice(3, 13), project]);
  // Wide first: the numbers have loaded, so their absence at 1440 is about room.
  await page.setViewportSize({ width: 5120, height: 900 });
  await expect(twelve.getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(twelve.getByTestId("tab-project-numbers")).toHaveCount(0);
});

test("all four numbers sit beside a whole name, each with its hover text", async ({ page, request }) => {
  const started = await request.post(`${E2E_BASE}/api/scripts/run`, {
    data: { projectPath: dir, scriptName: "dev" },
    ignoreHTTPSErrors: true,
  });
  expect(started.ok()).toBe(true);
  const { processId } = await started.json();
  // Only the budget is stubbed: real points need a quota history on the machine.
  await page.route("**/api/usage/projects/quota", (route) => route.fulfill({
    json: {
      quotaHistory: true,
      cachedAt: new Date().toISOString(),
      projects: [{ projectId: boardIdForPath(dir), projectPath: dir, points24h: 1, measured24h: 1, limit: 30, limitValue: 30, limitUnit: "pct", surfaces: {}, topChats: [] }],
    },
  }));
  try {
    const bar = await open(page, [chats[0]!, project]);
    const tab = bar.locator(`[data-pane-id="${project}"]`);
    await tab.click();
    // A file is counted once it is open in the project's window.
    await tab.getByTestId("tab-project-number-git").click();
    await page.getByTestId("project-sidebar-git-section").getByText("note.md").dblclick();
    for (const kind of ["git", "processes", "files", "budget"]) {
      const number = tab.getByTestId(`tab-project-number-${kind}`);
      await expect(number).toBeVisible({ timeout: 20_000 });
      await expect(number).toHaveAttribute("title", /1/);
    }
    await expect(tab.getByTestId("tab-project-number-budget")).toHaveText("1%/30%");
    // The name is whole to the fraction of a pixel: a third short already draws the dots.
    await expect.poll(() => tab.getByTestId("pane-tab-label").evaluate((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return range.getBoundingClientRect().width - label.getBoundingClientRect().width;
    })).toBeLessThanOrEqual(0.05);
  } finally {
    await request.post(`${E2E_BASE}/api/scripts/${processId}/stop`, { ignoreHTTPSErrors: true });
  }
});

test("a name too long for the widest tab takes no numbers", async ({ page }) => {
  const long = canonicalTmpDir("e2e-tabs-un-progetto-dal-nome-molto-molto-lungo");
  mkdirSync(long, { recursive: true });
  writeFileSync(`${long}/note.md`, "one\n");
  initGitRepo(long);
  writeFileSync(`${long}/note.md`, "two\n");
  try {
    const bar = await open(page, [chats[0]!, project, `project:${encodeURIComponent(long)}`]);
    // The short one carries its number: the numbers have loaded.
    await expect(bar.locator(`[data-pane-id="${project}"]`).getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
    const tab = bar.locator(`[data-pane-id="project:${encodeURIComponent(long)}"]`);
    await expect.poll(async () => Math.round((await tab.boundingBox())!.width)).toBe(320);
    await expect(tab.getByTestId("tab-project-numbers")).toHaveCount(0);
  } finally {
    removeTmpDir(long);
  }
});

test("screenshots at four widths, light and dark", async ({ page }) => {
  await open(page, [...chats.slice(0, 3), project]);
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${SHOTS}/tabs-${width}${colorScheme === "dark" ? "-dark" : ""}.jpg`, quality: 70 });
    }
  }
});
