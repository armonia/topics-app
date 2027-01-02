/**
 * board-version-comments.spec.ts: a version has the conversation a card has.
 * A comment written in its panel is read back after a reload, on a desktop and
 * on a phone, and nothing of it is a card's. With a video in it the page still answers.
 *
 * @covers KANBAN-VERSION-COMMENTS-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { basename, resolve } from "path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE, testServerEnv } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { projectIdForPath } from "../../shared/board";

hermetic(test);

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-version-comments-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const VERSION = "Release 2.0";
let topicId: string | null = null;

/** The board is reached on a desktop, the panel opened at the width under test: a resize remounts the pane. */
async function openVersion(page: Page, width: number, height: number) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedProjectPane(page.request, PROJECT_PATH);
  await page.goto(E2E_BASE);
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, new RegExp(basename(PROJECT_PATH))).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
  await page.setViewportSize({ width, height });
  await page.getByTestId("goal-card").filter({ hasText: VERSION }).click();
  await expect(page.getByTestId("goal-panel")).toBeVisible();
}

test.describe("Version comments", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-version-comments" }));
    topicId = (await createTopic(request, "E2E-VersionComments", { projectPath: PROJECT_PATH })).id;
    const post = async <T,>(path: string, data: unknown): Promise<T> => {
      const res = await request.post(`${E2E_BASE}${path}`, { data });
      expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    };
    const card = await post<{ id: string }>(`/api/boards/${PROJECT_ID}/tasks`, { text: "Write the release notes", status: "todo" });
    const { id: areaId } = await post<{ id: string }>("/api/plan/areas", { projectId: PROJECT_ID, name: "App" });
    const { id: milestoneId } = await post<{ id: string }>("/api/plan/milestones", { areaId, title: VERSION });
    expect((await request.put(`${E2E_BASE}/api/plan/links/${card.id}`, { data: { milestoneId } })).ok()).toBe(true);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });

  for (const [width, height] of [[1440, 900], [375, 812]] as const) {
    test(`at ${width}px a comment on a version survives a reload`, async ({ page }, testInfo) => {
      const words = `Ship it on Friday (${width})`;
      await openVersion(page, width, height);
      const panel = page.getByTestId("goal-panel");
      const conversation = panel.getByTestId("goal-conversation");
      await panel.getByTestId("task-reply-input").fill(words);
      await panel.getByTestId("task-composer-submit").click();
      await expect(conversation.getByText(words)).toBeVisible();
      await expect(panel.getByTestId("task-reply-input")).toHaveValue("");

      await openVersion(page, width, height);
      await conversation.getByText(words).scrollIntoViewIfNeeded();
      await expect(conversation.getByText(words)).toBeInViewport();
      // The bubble of what the person wrote, not under the composer and not wider than the screen.
      const bubble = (await conversation.locator(".user-bubble").filter({ hasText: words }).boundingBox())!;
      const composer = (await panel.getByTestId("task-composer").boundingBox())!;
      expect(bubble.y + bubble.height).toBeLessThanOrEqual(composer.y);
      expect(bubble.x + bubble.width).toBeLessThanOrEqual(width);
      await testInfo.attach(`version-comments-${width}`, {
        body: await page.screenshot({ path: testInfo.outputPath(`version-comments-${width}.png`) }), contentType: "image/png",
      });
    });
  }

  test("a first read that fails is said as a read, not as an action that went through", async ({ page }) => {
    await page.route(/\/api\/plan\/comments\?/, (route) => route.abort());
    await openVersion(page, 1440, 900);
    const panel = page.getByTestId("goal-panel");
    await expect(panel.getByTestId("goal-comments-unread")).toBeVisible();
    await expect(panel.getByTestId("task-stale-warning")).toHaveCount(0);
  });

  // WebKit solved a percentage height again at every flex box above the player, and the whole window hung (#6602, #6638).
  test("a version with a video in a comment opens, and the page answers within two seconds", async ({ page, request }, testInfo) => {
    const dir = `${testServerEnv().TOPICS_HOME}/media/e2e-version-clip`;
    mkdirSync(dir, { recursive: true });
    copyFileSync(resolve(__dirname, "fixtures/video/clip.webm"), `${dir}/clip.webm`);
    try {
      const sent = await request.post(`${E2E_BASE}/api/plan/comments`, { data: { projectId: PROJECT_ID, title: VERSION, content: "Here is the clip", media: [`${dir}/clip.webm`] } });
      expect(sent.ok(), await sent.text()).toBe(true);
      await openVersion(page, 1440, 900);
      const panel = page.getByTestId("goal-panel");
      const video = panel.getByTestId("goal-conversation").locator('[data-testid="media-video"] video');
      await expect(video).toBeVisible({ timeout: 15_000 });
      await video.scrollIntoViewIfNeeded();
      // The clip is read, not only its empty box drawn.
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0);
      // Each measure lays the panel out from scratch, as typing in it does.
      const from = Date.now();
      const heights = await Promise.race([
        panel.evaluate((el) => [1, 2, 3].map((n) => { (el as HTMLElement).style.paddingBottom = `${n}px`; return (el as HTMLElement).offsetHeight; })),
        new Promise<null>((done) => { setTimeout(() => done(null), 2_000); }),
      ]);
      expect(heights, "the page did not answer within two seconds").not.toBeNull();
      testInfo.annotations.push({ type: "answer-ms", description: String(Date.now() - from) });
      await panel.getByTestId("task-reply-input").fill("It plays");
      await expect(panel.getByTestId("task-reply-input")).toHaveValue("It plays");
      await page.screenshot({ path: testInfo.outputPath("version-clip.png") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Last: it renames the version the others open.
  test("an unsent comment follows the version's new name", async ({ page }) => {
    await openVersion(page, 1440, 900);
    const panel = page.getByTestId("goal-panel");
    await panel.getByTestId("task-reply-input").fill("Not sent yet");
    await panel.getByTestId("goal-rename").click();
    const name = panel.getByRole("textbox").and(panel.locator("input")).first();
    await name.fill(`${VERSION} final`);
    await name.press("Enter");
    await expect(panel.getByRole("heading", { name: `${VERSION} final` })).toBeVisible();
    await expect(panel.getByTestId("task-reply-input")).toHaveValue("Not sent yet");
  });
});
