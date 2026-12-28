/** THROWAWAY: the connected Review column beside the approved drawing. Never committed. */
import { mkdirSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { openSceneBoard, seedBoardScene } from "./helpers/board-scene";
import { resetPaneStore } from "./helpers/api-fixtures";

hermetic(test);
test.describe.configure({ timeout: 200_000, retries: 0 });
const OUT = "test-results/rc/shots";
const drawing = JSON.parse(readFileSync("scripts/.rc-drawing.json", "utf8")) as Record<string, string>;

for (const [width, height, touch] of [[390, 844, true], [834, 1112, true], [1440, 900, false]] as const) {
  test(`shots ${width}`, async ({ browser, request }) => {
    mkdirSync(OUT, { recursive: true });
    await resetPaneStore(request, ["__board__"]);
    const scene = await seedBoardScene(request, `rc-${width}`);
    const site = scene.board.form!;
    const add = async (text: string) => ((await (await request.post(`/api/boards/${site}/tasks`, { data: { text, status: "review", createdBy: "agent:board" } })).json()) as { id: string }).id;
    const about = await add("Testi della pagina chi siamo");
    const sale = await add("Banner dei saldi di gennaio");
    await request.post(`/api/test/tasks/${about}/dispatch-state`, { data: { state: "working" } });
    await request.post(`/api/test/tasks/${sale}/checks`, { data: { state: "running" } });
    await request.post(`/api/test/tasks/${scene.ids.card}/anchored-comment`, { data: { author: "agent", messageId: "m1", content: "```question\nQuale messaggio mostro quando la carta è rifiutata?\n- Riprova con un'altra carta (consigliata)\n- Chiama la banca\n```" } });
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, locale: "it-IT", reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      const col = page.getByTestId("kanban-column-review").filter({ visible: true });
      await expect(col.getByTestId("review-moving-count")).toHaveText("2");
      await col.evaluate((el) => el.scrollIntoView({ inline: "center" }));
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(500);
        await page.screenshot({ path: `${OUT}/bacheca-${width}-${scheme}.png`, animations: "disabled" });
        const w = Math.round((await col.boundingBox())!.width);
        // The whole column, as tall as its cards, and the approved drawing in the same frame and theme.
        const clone = async (id: string, html: string | null) => {
          await page.evaluate(([h, cw]) => {
            const src = document.querySelector('[data-testid="kanban-column-review"]') as HTMLElement;
            const box = document.createElement("div");
            box.id = "rc";
            box.style.cssText = `position:fixed;left:0;top:0;z-index:99999;width:${cw}px`;
            const frame = src.cloneNode(true) as HTMLElement;
            frame.style.cssText = `width:${cw}px;max-width:none;height:auto;max-height:none`;
            const inner = frame.querySelector('[data-testid="kanban-column-body-review"]') as HTMLElement;
            inner.style.cssText = "overflow:visible;height:auto;padding-bottom:12px";
            if (h) inner.innerHTML = h as string;
            box.style.background = getComputedStyle(document.body).backgroundColor;
            box.append(frame);
            document.body.append(box);
          }, [html, w] as const);
          await page.setViewportSize({ width, height: 2600 });
          const buf = await page.locator("#rc").screenshot({ path: `${OUT}/${id}-${width}-${scheme}.png`, animations: "disabled" });
          await page.evaluate(() => document.getElementById("rc")?.remove());
          await page.setViewportSize({ width, height });
          return buf.toString("base64");
        };
        const a = await clone("disegno", drawing.full!);
        const b = await clone("colonna", null);
        const sheet = await browser.newPage({ viewport: { width: w * 2 + 90, height: 1000 } });
        const dark = scheme === "dark";
        await sheet.setContent(`<body style="margin:0;padding:24px;display:flex;gap:40px;align-items:flex-start;font:600 15px sans-serif;background:${dark ? "#111" : "#eee"};color:${dark ? "#eee" : "#111"}"><div>Disegno approvato<br><br><img width=${w} src="data:image/png;base64,${a}"></div><div>Collegata<br><br><img width=${w} src="data:image/png;base64,${b}"></div></body>`);
        await sheet.screenshot({ path: `${OUT}/confronto-${width}-${scheme}.png`, fullPage: true });
        await sheet.close();
      }
    } finally {
      await context.close();
      await scene.dispose(request);
    }
  });
}
