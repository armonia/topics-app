/**
 * A video or audio file opened in Topics starts STOPPED and MUTED.
 *
 * Both doors are measured on the real `<video>` element: the browser pane an
 * agent opens with a file path, and the evidence viewer of the board.
 *
 * @covers MEDIA-05
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { goToApp } from "./helpers";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { createTopic, deleteTask, deleteTopic, closeAllBrowserContexts, waitForTopicVisible } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath } from "../../shared/board";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-media-paused-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
// Allowlisted by `/api/media`.
const MEDIA_DIR = join(E2E_DATA_DIR, ".app-data", "media", "media-paused");
const CLIP = join(MEDIA_DIR, "clip.mp4");

/** Two seconds, 320x180, VP9 + Opus in MP4: it really decodes and has a sound track. */
const CLIP_B64 =
  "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";

let topicId = "";
let projectTopicId = "";
let taskId = "";

/** The state of the player, read where the video actually lives. */
interface PlayerState { paused: boolean; muted: boolean; readyState: number }

const READ_PLAYER = "const v = document.querySelector('video'); return v ? { paused: v.paused, muted: v.muted, readyState: v.readyState } : null";

test.describe("media opens stopped and muted", () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-media-paused" }));
    mkdirSync(MEDIA_DIR, { recursive: true });
    writeFileSync(CLIP, Buffer.from(CLIP_B64, "base64"));
    topicId = (await createTopic(request, "E2E-MediaPaused-Pane")).id;
    projectTopicId = (await createTopic(request, "E2E-MediaPaused", { projectPath: PROJECT_PATH })).id;
    const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, {
      data: { text: "Delivery with a clip", status: "review" },
    });
    taskId = ((await res.json()) as { id: string }).id;
    const patch = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${taskId}`, {
      data: { previewImage: CLIP, status: "review" },
    });
    expect(patch.ok()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request);
    if (taskId) await deleteTask(request, PROJECT_ID, taskId);
    for (const id of [topicId, projectTopicId]) if (id) await deleteTopic(request, id);
    removeTmpDir(MEDIA_DIR);
    removeTmpDir(PROJECT_PATH);
  });

  test("MEDIA-05: the pane an agent opens on an .mp4 shows it paused and muted", async ({ page }) => {
    await goToApp(page);
    await waitForTopicVisible(page, topicId, { timeout: 15_000 });
    // The agent's door (the `open_browser_pane` tool), with a plain file path.
    const resp = await page.request.post(`${E2E_BASE}/api/topics/${encodeURIComponent(topicId)}/browser/open-pane`, {
      data: { url: CLIP },
    });
    expect(resp.ok()).toBe(true);
    const { contextId = topicId } = (await resp.json()) as { contextId?: string };
    await expect(page.locator("[data-browser-pane]").first()).toBeVisible({ timeout: 15_000 });

    const read = async (): Promise<PlayerState | null> => {
      const res = await page.request.post(`${E2E_BASE}/api/browsers/${encodeURIComponent(contextId)}/agent/eval`, {
        data: { expression: READ_PLAYER },
      });
      return res.ok() ? (((await res.json()) as { result?: PlayerState | null }).result ?? null) : null;
    };
    // Metadata in: from here on an autoplaying document would already be running.
    await expect.poll(async () => (await read())?.readyState ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(await read()).toMatchObject({ paused: true, muted: true });
  });

  test("MEDIA-05b: the evidence viewer opens a clip paused and muted", async ({ page }) => {
    await openBoard(page);
    // On a card the click on the clip opens the viewer.
    await page.locator('[data-testid="preview-card"] video').first().click();
    const video = page.getByTestId("preview-lightbox").locator("video");
    await expect(video).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThan(0);
    expect(await video.evaluate((v: HTMLVideoElement) => ({ paused: v.paused, muted: v.muted }))).toEqual({ paused: true, muted: true });

    // Screens for the design-system gate: the viewer, then the task drawer with
    // its delivery band, at the four widths. A layout change may remount the
    // board and drop either surface, so each width reopens what is missing.
    const lightbox = page.getByTestId("preview-lightbox");
    await shoot(page, "media-viewer", lightbox, () => page.locator('[data-testid="preview-card"] video').first().click());
    if (await lightbox.isVisible()) await page.getByTestId("lightbox-close").click();
    await page.setViewportSize({ width: 1440, height: 900 });
    const review = page.getByTestId("kanban-column-review");
    await shoot(page, "media-delivery-band", page.getByTestId("task-detail-drawer"), () => review.getByText("Delivery with a clip").click());
  });
});

async function shoot(page: Page, name: string, surface: Locator, open: () => Promise<void>): Promise<void> {
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    // Give a remount the chance to happen before asking what is on screen.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (!(await surface.isVisible())) await open();
    await expect(surface).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: `test-results/visual-proof/${name}-${width}.png` });
  }
}

async function openBoard(page: Page): Promise<void> {
  await page.goto("/");
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, /e2e-media-paused/).click({ timeout: 20_000 });
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 20_000 });
  if (await page.locator('[data-testid^="kanban-column-"]').first().isVisible().catch(() => false)) return;
  await (await openAddMenuItem(page, "pane-add-menu-kanban")).click();
}
