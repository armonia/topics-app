/**
 * machine-heat.spec.ts - what a hot computer draws: one line in the column, one
 * in the chat that waits, one on the card that waits. Calm draws nothing.
 *
 * The server of the suite runs with the heat off, so the frames are written
 * into the socket. Screenshots go to `HEAT_SHOTS` (default: test-results/).
 *
 * @covers TURN-CEILING-05
 */
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { apiCreateTask, openGlobalBoard } from "./helpers/board-topbar";
import { canonicalTmpRoot } from "./helpers/file-project";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);

const STAMP = Date.now();
const DIR = `${canonicalTmpRoot()}/e2e-heat-${STAMP}`;
const CARD = "Rilascio della nuova scheda";
const CHAT = `heat-${STAMP}`;
const SHOTS = process.env.HEAT_SHOTS ?? join(process.cwd(), "test-results", "machine-heat");
let topic: { id: string; name: string };
let taskId = "";

/** The socket, with the frames a hot server would send after its snapshot; calm when `hot` is false. */
async function heatSocket(page: Page, hot: boolean) {
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      ws.send(m);
      if (!hot || !String(m).includes('"turn:snapshot"')) return;
      ws.send(JSON.stringify({
        type: "heat:state", level: 3, since: Date.now() - 60_000, resumeAt: Date.now() + 4 * 60_000,
        cause: { name: "swift-build", kind: "compile", project: "arm-tracker", sessionKey: null },
        paused: [], stuckSince: null, machine: "Mac",
      }));
      ws.send(JSON.stringify({ type: "turn:queued", sessionKey: `topic:${topic.id.slice(0, 8)}`, queued: true, machine: "Mac" }));
    });
  });
}

/** The card as the server maps it while the queue is held for heat. */
async function heldCard(page: Page) {
  await page.route((url) => url.pathname === "/api/all-boards/tasks", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json() as { tasks?: { id: string; queueReason?: unknown }[] };
    for (const t of body.tasks ?? []) {
      if (t.id === taskId) t.queueReason = { kind: "resource_pressure", tone: "waiting", key: "board.queue.heat" };
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

test.describe("A hot computer is said in one line where someone waits", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(DIR, { recursive: true });
    writeFileSync(`${DIR}/package.json`, JSON.stringify({ name: "heat" }));
    topic = await createTopic(request, CHAT);
    taskId = (await apiCreateTask(request, boardIdForPath(DIR), CARD, "todo")).split(":")[1]!;
  });

  test.afterAll(async ({ request }) => {
    await request.delete(`/api/boards/${boardIdForPath(DIR)}/tasks/${taskId}`).catch(() => {});
    await deleteTopic(request, topic.id).catch(() => {});
    rmSync(DIR, { recursive: true, force: true });
  });

  // The four widths of the visual proof (`visual-proof.json`).
  for (const [width, height] of [[1440, 900], [375, 812], [768, 1024], [3440, 1440]] as const) {
    test(`column, chat and card at ${width}`, async ({ page }) => {
      await resetPaneStore(page.request, [topic.id]);
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: "light" });
      await heatSocket(page, true);
      await heldCard(page);
      await page.goto("/");

      const signal = page.getByTestId("sidebar-heat");
      await expect(signal).toHaveText("Mac carico · compilazione · ~4 min", { timeout: 20_000 });
      await page.screenshot({ path: join(SHOTS, `colonna-${width}.png`) });

      await page.getByText(CHAT, { exact: true }).first().click();
      const strip = page.getByTestId("turn-queued-strip");
      await expect(strip).toContainText("Aspetta la compilazione · ~4 min");
      await expect(strip).toHaveCount(1);
      await expect(strip.getByRole("button", { name: `Riprendi ora ${CHAT}` })).toBeVisible();
      await page.screenshot({ path: join(SHOTS, `chat-${width}.png`) });
    });

    test(`card at ${width}`, async ({ page }) => {
      await resetPaneStore(page.request, [topic.id]);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await heatSocket(page, true);
      await heldCard(page);
      await page.goto("/");
      await openGlobalBoard(page);
      await page.setViewportSize({ width, height });
      // A held card folds with the others that wait, at the foot of Todo.
      await page.getByText("In attesa (1)").click();
      const line = page.getByTestId("board-heat-card");
      await expect(line).toContainText("Aspetta la compilazione · ~4 min", { timeout: 20_000 });
      await expect(line.getByRole("button", { name: `Riprendi ora ${CARD}` })).toBeVisible();
      // Columns scroll sideways: bring the whole card into the shot.
      await line.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "center" }));
      await page.screenshot({ path: join(SHOTS, `card-${width}.png`) });
    });

    test(`calm draws nothing at ${width}`, async ({ page }) => {
      await resetPaneStore(page.request, [topic.id]);
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: "light" });
      await heatSocket(page, false);
      await page.goto("/");
      await expect(page.getByText(CHAT, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("sidebar-heat")).toHaveCount(0);
      await page.screenshot({ path: join(SHOTS, `calmo-${width}.png`) });
    });
  }
});
