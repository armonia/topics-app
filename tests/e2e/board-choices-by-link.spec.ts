/**
 * A card in review with its answers written on it shows them however it is opened: from its column, and by its link
 * (`/task/<id>`), which is where a notification lands.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { mkdirSync } from "node:fs";

hermetic(test);

const ASK = "Posso togliere le copie di lavoro ferme? La cartella sparisce per sempre.";
const OPTIONS = ["Togli le 175 (consigliata)", "Anche le altre 44", "Non togliere niente"];

for (const size of [{ name: "computer", width: 1440, height: 900, touch: false }, { name: "phone", width: 390, height: 844, touch: true }]) {
  test(`opened by its link, a card in review offers the answers written on it: ${size.name}`, async ({ browser, request }) => {
    const temp = `${canonicalTmpRoot()}/e2e-link-${Date.now()}`;
    const path = `${temp}/Disco`;
    mkdirSync(path, { recursive: true });
    const board = boardIdFor(path);
    await ensureBoardProject(request, board);
    await resetPaneStore(request, []);
    const made = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Pulire il disco", status: "review" } });
    expect(made.ok(), await made.text()).toBe(true);
    const { id } = (await made.json()) as { id: string };
    let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    try {
      const patched = await request.patch(`/api/boards/${board}/tasks/${id}`, { data: { humanAsk: ASK, humanAskClass: "irreversible", humanAskOptions: OPTIONS } });
      expect(patched.ok(), await patched.text()).toBe(true);
      // Later words in the thread, as on the live card: the question is the card's own, not a block of the thread.
      expect((await request.post(`/api/boards/${board}/tasks/${id}/comments`, { data: { content: "Misurate ieri: 10 GB." } })).ok()).toBe(true);
      // Both reads of a single card hand the answers back.
      for (const url of [`/api/boards/${board}/tasks/${id}`, `/api/all-boards/tasks/${id}`]) {
        const got = (await (await request.get(url)).json()) as { task: { humanAskOptions?: string[] } };
        expect(got.task.humanAskOptions, url).toEqual(OPTIONS);
      }

      context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, ...(size.touch ? { isMobile: true } : {}), locale: "it-IT", reducedMotion: "reduce" });
      const page = await context.newPage();
      await page.goto(`/task/${id}`);
      const box = page.getByTestId("task-ask-box").filter({ visible: true });
      await expect(box).toBeVisible({ timeout: 30_000 });
      for (const option of OPTIONS) await expect(box).toContainText(option.replace(" (consigliata)", ""), { timeout: 15_000 });
    } finally {
      await context?.close();
      await deleteTask(request, board, id);
      removeTmpDir(temp);
    }
  });
}
