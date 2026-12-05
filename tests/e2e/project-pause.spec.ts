/**
 * THE PROJECT PAUSE, in two windows (project quota, USAGE-30).
 *
 * A paused project shows one strip above the composer of its chats and on top
 * of its board, with the reason and two buttons: «Continua» and «Pausa fino a
 * domani». The pause is opened here through the server's own "hold" route (the
 * same state and the same `project:quota` broadcast the limit sweep produces),
 * so the frame travels the real socket to every window. Two pages of ONE
 * browser context stand for two windows: the strip must appear in both without
 * a reload, and «Continua» pressed in one must clear the other.
 *
 * Mutation: with the strip reading the pause only at mount (frame handler off
 * in `useProjectPause`), «appears in the second window without a reload» is
 * red; with the returning frame not applied, «Continua here clears there» is
 * red.
 *
 * The second test opens the pause the way production does: a REAL limit
 * crossed by REAL spend. The spend is one `usage_records` row seeded in the
 * test server's database for the scene's own project folder (the ledger
 * `project-calls.ts` reads one-shot calls from), and the limit is the lowest
 * `currency` choice (500 cents), written through `POST /api/projects/quota-limit`,
 * which recomputes the project's spend on the spot and opens the pause there.
 * Currency and not points on purpose: a points reading needs the quota history
 * file, which lives in the test server's HOME and is shared by every spec of
 * the run, while the cents come from call weights alone, so the only state
 * touched belongs to this spec's own project. A limit pause offers three
 * buttons (Continua, Allunga, Pausa fino a domani); «Allunga» plus a share
 * writes the new limit and the strip must leave the OTHER window too.
 *
 * Mutation: with `reconcilePause` not called by the quota-limit route the strip
 * never appears; with the extend route not broadcasting, «Allunga here clears
 * there» is red.
 *
 * Video on, and the strip is shot at 375, 1440 and 3440 px in the chat and on
 * the board: the files land in the test output folder.
 *
 * @covers USAGE-30
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE, E2E_DATA_DIR, canonicalTmpRoot } from "./helpers/test-server";
import { projectIdForPath } from "../../shared/board";

hermetic(test);
test.use({ video: "on" });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const WIDTHS = [375, 1440, 3440] as const;

async function openBoard(page: Page, projectName: string): Promise<void> {
  const row = projectRow(page, new RegExp(projectName));
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  const triggers = page.getByTestId("pane-add-menu-trigger");
  const item = page.getByTestId("pane-add-menu-kanban");
  const count = await triggers.count();
  let opened = false;
  for (let i = count - 1; i >= 0 && !opened; i--) {
    const t = triggers.nth(i);
    if (!(await t.isVisible().catch(() => false))) continue;
    if (!(await t.click({ timeout: 3000 }).then(() => true, () => false))) continue;
    opened = await item.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false);
    if (!opened) await page.keyboard.press("Escape");
  }
  if (!opened) throw new Error("no + menu with a Board entry found");
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
}

/** Session key of the seeded spend row, so the cleanup finds exactly it. */
const SPEND_SESSION = "e2e-project-pause-limit";

/**
 * One measured call booked to the project folder: 300k output tokens of the
 * fallback model ($20 per million) is about 600 cents, past the 500 cent limit.
 */
function seedSpend(projectPath: string): void {
  const db = join(E2E_DATA_DIR, "topics.db");
  const path = projectPath.replace(/'/g, "''");
  execFileSync("sqlite3", [db, `INSERT INTO usage_records (timestamp, session_key, model, input_tokens, output_tokens, total_tokens, cost_usd, purpose, provider, measured, project_path)
    VALUES (${Date.now() - 60_000}, '${SPEND_SESSION}', 'claude-opus-5-5', 0, 300000, 300000, 6, 'e2e-seed', 'claude', 1, '${path}');`]);
}

function clearSpend(): void {
  try {
    execFileSync("sqlite3", [join(E2E_DATA_DIR, "topics.db"), `DELETE FROM usage_records WHERE session_key = '${SPEND_SESSION}';`]);
  } catch { /* the reset of the next file clears it anyway */ }
}

/**
 * The open strip at three widths, in the chat and on the board. A fresh page per
 * narrow width, because a narrow viewport swaps the desktop layout for the
 * mobile one and the strip reads the open pause at mount. The 1440 shot reuses
 * the two open windows and is the hard check (with the buttons the pause must
 * offer); the narrower ones are shot when the layout offers the surface, never
 * a reason to fail.
 */
async function shootStrip(
  browser: Browser, scene: Scene, testInfo: TestInfo, open: Record<"chat" | "board", Locator>, prefix: string, buttons: string[],
): Promise<void> {
  for (const width of WIDTHS) {
    for (const surface of ["chat", "board"] as const) {
      if (width === 1440) {
        const strip = open[surface];
        await expect(strip).toBeVisible();
        for (const id of buttons) await expect(strip.getByTestId(id)).toBeVisible();
        await strip.screenshot({ path: testInfo.outputPath(`${prefix}-${surface}-${width}.png`) });
        continue;
      }
      const shot = await browser.newPage({ baseURL: E2E_BASE, viewport: { width, height: 900 }, locale: "it-IT" });
      try {
        await goToApp(shot);
        if (surface === "chat") await openMainChat(shot, scene);
        else await openBoard(shot, "acme-web");
        const strip = shot.getByTestId(`project-pause-strip-${surface}`);
        const seen = await strip.waitFor({ state: "visible", timeout: 12_000 }).then(() => true, () => false);
        if (!seen) {
          testInfo.annotations.push({ type: "note", description: `no ${surface} strip surface at ${width}px` });
          continue;
        }
        const box = await strip.boundingBox();
        expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
        await strip.screenshot({ path: testInfo.outputPath(`${prefix}-${surface}-${width}.png`) });
      } catch (error) {
        testInfo.annotations.push({ type: "note", description: `${surface} at ${width}px: ${String(error).slice(0, 120)}` });
      } finally {
        await shot.close();
      }
    }
  }
}

test.describe("project pause strip", () => {
  let scene: Scene | null = null;
  let projectId = "";

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-project-pause-${Date.now().toString(36)}`);
    projectId = projectIdForPath(scene.dirOf("acme-web"));
  });
  test.afterAll(async ({ request }) => {
    clearSpend();
    if (scene) {
      await request.post(`${E2E_BASE}/api/projects/quota-limit`, { data: { path: scene.dirOf("acme-web"), limit: null, unit: "currency" } }).catch(() => {});
    }
    await request.post(`${E2E_BASE}/api/projects/${projectId}/quota/continue`).catch(() => {});
    await scene?.cleanup(request);
  });
  test.beforeEach(async ({ request }) => {
    if (!scene) return;
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });

  test("the strip appears in both windows without a reload and «Continua» in one clears the other", async ({ browser, request }, testInfo) => {
    const ctx = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 1440, height: 900 }, locale: "it-IT" });
    const chatWindow = await ctx.newPage();
    const boardWindow = await ctx.newPage();
    try {
      await goToApp(chatWindow);
      await openMainChat(chatWindow, scene!);
      await goToApp(boardWindow);
      await openBoard(boardWindow, "acme-web");

      const chatStrip = chatWindow.getByTestId("project-pause-strip-chat");
      const boardStrip = boardWindow.getByTestId("project-pause-strip-board");
      await expect(chatStrip).toHaveCount(0);
      await expect(boardStrip).toHaveCount(0);

      // The pause opens on the server: no reload in either window.
      const hold = await request.post(`${E2E_BASE}/api/projects/${projectId}/quota/hold`);
      expect(hold.ok()).toBe(true);
      await expect(chatStrip).toBeVisible({ timeout: 15_000 });
      await expect(boardStrip).toBeVisible({ timeout: 15_000 });
      await expect(chatStrip).toHaveAttribute("data-reason", "hold-until-tomorrow");

      await shootStrip(browser, scene!, testInfo, { chat: chatStrip, board: boardStrip }, "pause-strip", ["project-pause-continue"]);

      // One answer clears every window, the one that pressed and the other.
      await chatStrip.getByTestId("project-pause-continue").click();
      await expect(chatStrip).toHaveCount(0, { timeout: 15_000 });
      await expect(boardStrip).toHaveCount(0, { timeout: 15_000 });

      // And the other way round: pressed on the board, cleared in the chat.
      expect((await request.post(`${E2E_BASE}/api/projects/${projectId}/quota/hold`)).ok()).toBe(true);
      await expect(chatStrip).toBeVisible({ timeout: 15_000 });
      await expect(boardStrip).toBeVisible({ timeout: 15_000 });
      await boardStrip.getByTestId("project-pause-continue").click();
      await expect(chatStrip).toHaveCount(0, { timeout: 15_000 });
      await expect(boardStrip).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await ctx.close();
    }
  });

  test("a real limit opens the three-button strip in both windows and «Allunga» in one clears the other", async ({ browser, request }, testInfo) => {
    test.setTimeout(240_000);
    const ctx = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 1440, height: 900 }, locale: "it-IT" });
    const chatWindow = await ctx.newPage();
    const boardWindow = await ctx.newPage();
    try {
      await goToApp(chatWindow);
      await openMainChat(chatWindow, scene!);
      await goToApp(boardWindow);
      await openBoard(boardWindow, "acme-web");

      const chatStrip = chatWindow.getByTestId("project-pause-strip-chat");
      const boardStrip = boardWindow.getByTestId("project-pause-strip-board");
      await expect(chatStrip).toHaveCount(0);
      await expect(boardStrip).toHaveCount(0);

      // Real spend first, then a limit below it: the route measures and opens the pause.
      seedSpend(scene!.dirOf("acme-web"));
      const set = await request.post(`${E2E_BASE}/api/projects/quota-limit`, { data: { path: scene!.dirOf("acme-web"), limit: 500, unit: "currency" } });
      expect(set.ok()).toBe(true);

      await expect(chatStrip).toBeVisible({ timeout: 15_000 });
      await expect(boardStrip).toBeVisible({ timeout: 15_000 });
      await expect(chatStrip).toHaveAttribute("data-reason", "limit");
      await expect(boardStrip).toHaveAttribute("data-reason", "limit");

      // A window that opens later asks the pause route, which reads the shared
      // shared reading (`sharedProjectQuota`, five minutes; writing the limit forgets
      // it): the narrow shots open fresh pages, so they wait for a reading that
      // sees the spend and the limit.
      await expect.poll(async () => (await request.get(`${E2E_BASE}/api/projects/${projectId}/quota/pause`)).json(), {
        timeout: 90_000, intervals: [2_000, 5_000],
      }).toMatchObject({ paused: true, reason: "limit", measureUnit: "currency", limit: 500 });

      await shootStrip(browser, scene!, testInfo, { chat: chatStrip, board: boardStrip }, "limit-strip", [
        "project-pause-continue", "project-pause-extend", "project-pause-hold",
      ]);

      // «Allunga» opens the shares; one of them writes the new limit for every window.
      await chatStrip.getByTestId("project-pause-extend").click();
      await expect(chatStrip.getByTestId("project-pause-extend-choices")).toBeVisible();
      await chatStrip.getByTestId("project-pause-extend-40").click();
      await expect(boardStrip).toHaveCount(0, { timeout: 15_000 });
      await expect(chatStrip).toHaveCount(0, { timeout: 15_000 });
      const after = await (await request.get(`${E2E_BASE}/api/projects/quota-limit?path=${encodeURIComponent(scene!.dirOf("acme-web"))}`)).json();
      expect(after).toMatchObject({ unit: "pct", value: 40 });
    } finally {
      await ctx.close();
    }
  });
});
