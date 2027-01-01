/**
 * A question asked at work with its own sentence (`short`) and what a yes does (`yes`): «Per te» reads the first as
 * its title and the second above the buttons. It goes through the real door an agent uses, so the server has to hand
 * both back on the card's row.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { mkdirSync } from "node:fs";

hermetic(test, { boardOpens: "for-you" });

const QUESTION = "Ci sono 11 cartelle di render ferme da tre giorni. Le sposto su iCloud togliendole dal disco?";
const SHORT = "Sposto su iCloud le 11 cartelle ferme?";
const YES = "Tornano da iCloud quando servono.";

for (const size of [{ name: "computer", width: 1440, height: 900, touch: false }, { name: "phone", width: 390, height: 844, touch: true }]) {
  test(`a question asked at work is read in its own sentence, with what a yes does: ${size.name}`, async ({ browser, request }) => {
    const temp = `${canonicalTmpRoot()}/e2e-short-${Date.now()}`;
    const path = `${temp}/Sito vetrina`;
    mkdirSync(path, { recursive: true });
    const board = boardIdFor(path);
    await ensureBoardProject(request, board);
    const topic = (await createTopic(request, "Pulizia del disco", { projectPath: path })).id;
    const made = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Torna (4° volta): disco pieno", status: "in_progress" } });
    expect(made.ok(), await made.text()).toBe(true);
    const { id } = (await made.json()) as { id: string };
    let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    try {
      // A `working` chip with no live turn behind it is an orphan the server puts back in the queue.
      await holdDispatchReconcile(request, 120_000);
      expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId: topic, dispatchState: "working" } })).ok()).toBe(true);
      const topics = (await (await request.get("/api/topics")).json()) as { topics: Record<string, { id: string; sessionKey: string }> };
      const key = Object.values(topics.topics).find((t) => t.id === topic)!.sessionKey;
      const pinned = await request.post(`/api/sessions/${encodeURIComponent(key)}/open-questions`, {
        data: { class: "decision", question: QUESTION, short: SHORT, yes: YES, options: [{ label: "Sì", recommended: true }, { label: "No" }] },
      });
      expect(pinned.status(), await pinned.text()).toBe(201);
      // The row of the card hands both back: this is what the page reads.
      const row = (await (await request.get(`/api/boards/${board}/tasks/${id}`)).json()) as { task: { openQuestions?: { short?: string; yes?: string }[] } };
      expect(row.task.openQuestions?.[0]).toMatchObject({ short: SHORT, yes: YES });

      await resetPaneStore(request, []);
      context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, ...(size.touch ? { isMobile: true } : {}), locale: "it-IT", reducedMotion: "reduce" });
      const page: Page = await context.newPage();
      await page.goto("/");
      await expect(async () => {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
        await expect(page.getByTestId("for-you-view")).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      const line = page.locator(`[data-for-you-row="${id}"] [data-testid="for-you-row"]`);
      await expect(line).toContainText(SHORT, { timeout: 30_000 });
      if (size.touch) await line.tap(); else await line.click();
      await expect(page.getByTestId("for-you-ask")).toHaveText(SHORT);
      await expect(page.getByTestId("for-you-yes")).toHaveText(YES);
    } finally {
      await context?.close();
      await deleteTask(request, board, id);
      await deleteTopic(request, topic);
      removeTmpDir(temp);
    }
  });
}
