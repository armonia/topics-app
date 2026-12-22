/**
 * project-channel-view.spec.ts - a project can show its chat channel.
 *
 * The board settings of a project have a "Channel" section: the picker offers
 * the chats the channel bridge already follows (empty by default), and the
 * chosen one shows its latest received messages, read-only. The bridge routes
 * are stubbed with `page.route` (the real files are never read); the binding
 * itself goes through the real project row, and survives a reload.
 *
 * Shots at 1440 and 375 land in test-results/project-channel-view.
 *
 * @covers PROJECT-CHANNEL-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const STAMP = Date.now();
const NAME = "chanview";
const ROOT = `${canonicalTmpRoot()}/e2e-${NAME}-${STAMP}`;
const DIR = `${ROOT}/${NAME}`;
const SHOTS = join(process.cwd(), "test-results", "project-channel-view");
const topicIds: string[] = [];

async function stubBridge(page: Page) {
  await page.route((url) => url.pathname === "/api/agent-channels", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ titles: { "900": "#team-alpha", "901": "#team-beta" } }) }));
  await page.route((url) => url.pathname === "/api/agent-channels/messages", (r) => {
    const chat = new URL(r.request().url()).searchParams.get("chat");
    const messages = chat === "900"
      ? [
          { id: 1, thread: null, text: "Release notes are ready for review", state: "done", created: Date.now() - 600_000, sender: "Ann" },
          { id: 2, thread: null, text: "Can someone check the staging deploy?", state: "working", created: Date.now() - 60_000, sender: "Bob" },
        ]
      : [];
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages }) });
  });
}

/**
 * The project window may ALREADY hold a Board pane: the previous test's page
 * flushes its pane store on close, and that write can land after this test's
 * reset (measured on a bundle built from HEAD, so it predates this spec: the
 * `+` menu then has no "Board" entry and the helper gives up). A Board tab that
 * is already there is opened by clicking it, which is what a person would do.
 */
async function boardAlreadyThere(page: Page): Promise<boolean> {
  if (await page.getByTestId("kanban-board").isVisible().catch(() => false)) return true;
  const tab = page.getByTestId("project-window").locator('[data-testid="pane-tab-label"]', { hasText: /^Board$/ });
  if ((await tab.count()) === 0) return false;
  await tab.first().click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
  return true;
}

async function openBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") {
    await projectsSection.click();
  }
  const row = projectRow(page, NAME);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15000 });
  if (await boardAlreadyThere(page)) return;
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
}

const gear = (page: Page) => page.getByTestId("kanban-board").getByTitle("Impostazioni auto-dispatch");

/** The per-board settings sit in a fold that starts closed. */
async function openThisBoardFold(page: Page) {
  const fold = page.getByTestId("settings-this-board");
  await expect(fold).toBeVisible({ timeout: 15000 });
  if ((await fold.getAttribute("open")) === null) await fold.locator("summary").first().click();
}

async function openChannel(page: Page) {
  await stubBridge(page);
  await page.goto("/");
  await openBoard(page);
  await gear(page).click();
  await openThisBoardFold(page);
}

test.describe("Project channel view", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(DIR, { recursive: true });
    writeFileSync(`${DIR}/package.json`, JSON.stringify({ name: NAME }, null, 2));
    const reg = await request.post(`${E2E_BASE}/api/projects`, { data: { name: NAME, slug: `${NAME}-${STAMP}`, path: DIR } });
    expect(reg.ok(), await reg.text()).toBe(true);
    const topic = await createTopic(request, `${NAME}-${STAMP}`, { projectPath: DIR });
    topicIds.push(topic.id);
  });

  test.afterAll(async ({ request }) => {
    for (const id of topicIds) await deleteTopic(request, id).catch(() => {});
    removeTmpDir(ROOT);
  });

  test("a project starts with no channel, binds one, shows its messages and keeps it after a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openChannel(page);
    const select = page.getByTestId("project-channel-select");
    await expect(select).toBeVisible({ timeout: 15000 });
    await expect(select).toContainText("Nessun canale");
    await expect(page.getByTestId("project-channel-messages")).toHaveCount(0);

    await select.click();
    await page.getByRole("option", { name: "#team-alpha" }).click();
    const list = page.getByTestId("project-channel-messages");
    await expect(list).toContainText("Release notes are ready for review");
    await expect(list).toContainText("Can someone check the staging deploy?");
    await page.screenshot({ path: join(SHOTS, "channel-1440.png") });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await openBoard(page);
    await gear(page).click();
    await openThisBoardFold(page);
    await expect(page.getByTestId("project-channel-select")).toContainText("#team-alpha");
    await expect(page.getByTestId("project-channel-messages")).toContainText("Bob");
  });

  test("on a phone the Channel section opens inside the window and shows the messages", async ({ page }) => {
    // Opened at 375 from the start: resizing an already open panel proves nothing.
    await page.setViewportSize({ width: 375, height: 800 });
    await openChannel(page);
    const select = page.getByTestId("project-channel-select");
    await select.scrollIntoViewIfNeeded();
    await expect(select).toBeVisible({ timeout: 15000 });
    if ((await select.textContent())?.includes("Nessun canale")) {
      await select.click();
      await page.getByRole("option", { name: "#team-alpha" }).click();
    }
    const list = page.getByTestId("project-channel-messages");
    await expect(list).toContainText("Release notes are ready for review");
    await list.scrollIntoViewIfNeeded();
    // toBeVisible also passes off screen: the box itself must sit in the window.
    for (const el of [select, list]) {
      const box = await el.boundingBox();
      expect(box, "the element has a box").not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(800);
    }
    await page.screenshot({ path: join(SHOTS, "channel-375.png") });
  });
});
