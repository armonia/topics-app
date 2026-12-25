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

/** Two seconds, 64x36, VP9 + Opus in MP4: it really decodes and has a sound track. */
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
    await shoot(page, "media-delivery-band", page.getByTestId("task-detail"), () => review.getByText("Delivery with a clip").click());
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
