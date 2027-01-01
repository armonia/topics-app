/**
 * The pictures of «Per te» at the four widths of the design system: the list, one request, and the drawer of a card.
 * Their names are the ones `openspec/changes/_visual-proof-auto/for-you-page/visual-proof.json` and the phone
 * question's entry ask for: a run's pictures are copied beside those files.
 *
 * @covers KANBAN-108
 */
import { expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";

hermetic(test, { boardOpens: "for-you" });
test.describe.configure({ timeout: 240_000 });

const ASKS = [
  { name: "Modulo di contatto", ask: "Va bene il testo «Ti rispondiamo entro domani»?", cls: "decision", options: ["Va bene (consigliata)", "Scrivi entro 24 ore"] },
  { name: "Foto della galleria", ask: "Le dodici foto nuove vanno online oggi?", cls: "public", options: ["Sì, online", "No, aspetta"] },
  { name: "Servizio di posta", ask: "Compro il servizio di posta a 4 euro al mese?", cls: "money", options: ["Sì, compralo", "No"] },
];
const WIDTHS = [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const;

test("the pictures of «Per te» and of a card at 375, 768, 1440 and 3440", async ({ page, request }, info) => {
  const temp = `${canonicalTmpRoot()}/e2e-for-you-proof-${Date.now()}`;
  const root = `${temp}/Studio/Sito vetrina`;
  mkdirSync(root, { recursive: true });
  writeFileSync(`${root}/package.json`, JSON.stringify({ name: "Sito vetrina" }));
  const board = boardIdFor(root);
  await ensureBoardProject(request, board);
  const ids: string[] = [];
  const create = async (data: Record<string, unknown>) => {
    const res = await request.post(`/api/boards/${board}/tasks`, { data: { createdBy: "agent:board", source: "riunione del lunedì", ...data } });
    expect(res.ok()).toBe(true);
    ids.push(((await res.json()) as { id: string }).id);
    return ids.at(-1)!;
  };
  let session = "";
  try {
    for (const a of ASKS) {
      const id = await create({ text: a.name, status: "review", description: a.ask });
      expect((await request.patch(`/api/boards/${board}/tasks/${id}`, { data: { humanAsk: a.ask, humanAskClass: a.cls, humanAskOptions: a.options } })).ok()).toBe(true);
    }
    // One at work, so the rows of who is working are in the picture.
    session = (await createTopic(request, "Promemoria al lavoro")).id;
    const working = await create({ text: "Spedire il promemoria del giorno prima", status: "in_progress" });
    await holdDispatchReconcile(request, 120_000);
    expect((await request.post(`/api/test/tasks/${working}/bind-topic`, { data: { topicId: session, dispatchState: "working" } })).ok()).toBe(true);
    await resetPaneStore(request, []);

    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      await page.goto("/");
      await expect(async () => {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
        await expect(page.getByTestId("for-you-view")).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      await expect(page.locator(`[data-for-you-row="${ids[0]}"]`)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("for-you-working")).toBeVisible();
      await page.screenshot({ path: info.outputPath(`for-you-list-${width}.jpg`), type: "jpeg", quality: 80 });
      // Narrow, one request takes the whole page: it is opened from its row.
      await page.locator(`[data-for-you-row="${ids[0]}"]`).getByTestId("for-you-row").click();
      await expect(page.getByTestId("for-you-request")).toBeVisible();
      await page.screenshot({ path: info.outputPath(`for-you-request-${width}.jpg`), type: "jpeg", quality: 80 });
      await page.goto(`/task/${ids[0]}`);
      await expect(page.getByTestId("task-detail-drawer").getByTestId("task-mandate")).toBeVisible();
      await page.screenshot({ path: info.outputPath(`drawer-${width}.jpg`), type: "jpeg", quality: 80 });
    }
  } finally {
    for (const id of ids) await deleteTask(request, board, id).catch(() => {});
    if (session) await deleteTopic(request, session).catch(() => {});
    removeTmpDir(temp);
  }
});
