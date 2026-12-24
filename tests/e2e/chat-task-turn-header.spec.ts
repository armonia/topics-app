/**
 * The head of the work in the chat of a task card: the card's title in the
 * strip above the transcript and the folded work row (title, count of
 * actions, duration), at desktop and phone widths, with a screenshot of each.
 *
 * @covers CHAT-USAB-01
 */
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpRoot } from "./helpers/file-project";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);

const STAMP = Date.now();
const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-taskhead-${STAMP}`;
const PROJECT_ID = boardIdFor(PROJECT_PATH);
const CARD_TITLE = `Rifinitura testata ${STAMP}`;

test.describe("La testata del lavoro nella chat di una card", () => {
  test.describe.configure({ timeout: 120_000 });
  let topicId = "";
  let topicName = "";
  let taskId = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-taskhead" }));
    topicName = `task-head-${STAMP}`;
    topicId = (await createTopic(request, topicName, { provider: "claude-code" })).id;
    const sessionKey = `topic:${topicId.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "sistema il modulo" });
    const calls = [
      { name: "Read", args: { file_path: "/src/a.ts" } },
      { name: "Edit", args: { file_path: "/src/a.ts" } },
      { name: "Bash", args: { command: "bun test" } },
    ];
    // One message per action, the way the importer writes a task session.
    for (const [i, c] of calls.entries()) {
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "",
        model: "claude-sonnet-4-5",
        latencyMs: 20_000,
        toolCalls: [{
          id: `th-${i}`,
          name: c.name,
          args: c.args,
          status: "success",
          result: "ok",
          startedAt: 1_700_000_000_000 + i * 1000,
          endedAt: 1_700_000_000_000 + i * 1000 + 800,
        }],
      });
    }
    await seedMessage(request, { sessionKey, role: "assistant", content: "Fatto: il modulo e' sistemato.", model: "claude-sonnet-4-5" });
    await ensureBoardProject(request, PROJECT_ID);
    const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: CARD_TITLE } });
    expect(res.ok()).toBe(true);
    taskId = ((await res.json()) as { id: string }).id;
    const bind = await request.post(`${E2E_BASE}/api/test/tasks/${taskId}/bind-topic`, {
      data: { topicId, dispatchState: "working" },
    });
    expect(bind.ok()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    if (taskId) await deleteTask(request, PROJECT_ID, taskId);
    if (topicId) await deleteTopic(request, topicId);
  });

  for (const width of [1440, 375]) {
    test(`titolo della card, lavoro e durata a ${width}px`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-USAB-01" });
      await page.setViewportSize({ width, height: 900 });
      await resetPaneStore(request, [topicId]);
      await goToApp(page);
      await openTopic(page, new RegExp(topicName));

      const strip = page.getByTestId("chat-task-card-strip");
      await expect(strip).toBeVisible({ timeout: 20_000 });
      await expect(strip).toContainText(CARD_TITLE);

      const fold = page.getByTestId("task-work-accordion");
      await expect(fold).toHaveCount(1, { timeout: 15_000 });
      await expect(fold.getByTestId("task-work-title")).toContainText(/\d+/);
      // The head of the turn: who did it, with which model, how long, how it ended.
      await expect(fold.getByTestId("turn-agent")).toBeVisible();
      await expect(fold.getByTestId("turn-model")).toContainText("Sonnet 4.5");
      await expect(fold.getByTestId("task-work-duration")).toBeVisible();
      // The turn duration stands alone: «in strumenti» is the tools arc only.
      await expect(fold.getByTestId("task-work-duration")).not.toContainText(/strument|tools/i);
      await expect(fold.getByTestId("turn-outcome")).toHaveAttribute("data-failed", "false");
      // One level only: no nested fold inside the card's fold.
      await fold.getByTestId("task-work-summary").click();
      await expect(fold.getByTestId("task-work-accordion")).toHaveCount(0);

      for (const el of [strip, fold]) {
        const box = await el.boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width + 1, "inside the viewport").toBe(true);
      }
      const shot = test.info().outputPath(`task-head-${width}.png`);
      await page.screenshot({ path: shot });
      await test.info().attach(`task-head-${width}`, { path: shot, contentType: "image/png" });
    });
  }
});
