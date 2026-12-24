import { expect, test } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { calls, openWindow, rowOf, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";
hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 120_000, retries: 1 });
const DIR = process.env.SHOTS_DIR!; const NEW = process.env.SHOT_SIDE === "after";
const NAMES = ["Menu: larghezze uguali", "Nuvola più realistica", "Preventivo per lo studio", "Rifinire la landing", "Foto del catalogo"];
let ids: string[] = [];
test.beforeEach(async ({ request }) => { ids = []; for (const n of NAMES) ids.push((await createTopic(request, n)).id); await resetPaneStore(request, ids); });
test.afterEach(async ({ request }) => { for (const id of ids) await deleteTopic(request, id); });
const quiet = async (page: import("@playwright/test").Page) => { await expect(page.getByText("Connessione al server")).toHaveCount(0); await page.evaluate(() => document.fonts.ready); };
test("drag out", async ({ context }) => {
  const main = await openWindow(context, "main"); await goToApp(main);
  await rowOf(main, NAMES[1]!).click(); await expect(tabOf(main, ids[1]!).first()).toBeAttached();
  const box = (await rowOf(main, NAMES[0]!).boundingBox())!;
  await main.mouse.move(box.x + 60, box.y + box.height / 2); await main.mouse.down();
  await main.mouse.move(box.x + 90, box.y + box.height / 2 + 6, { steps: 4 });
  if (NEW) await expect.poll(async () => (await calls(main, "window_drag_track")).length).toBe(1);
  await main.mouse.move(1436, 420, { steps: 12 }); await main.mouse.move(1700, 420, { steps: 4 }); await main.evaluate(() => document.elementFromPoint(1430, 420)!.dispatchEvent(new DragEvent("dragleave", { bubbles: true, clientX: 0, clientY: 0, relatedTarget: null }))); await main.waitForTimeout(400);
  if (NEW) { await main.evaluate(() => window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: true } }))); await expect(main.locator("[data-drag-away]")).toHaveCount(1); }
  await quiet(main); await main.screenshot({ path: `${DIR}/drag-1.png` });
  if (NEW) await main.evaluate(() => { window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: false } })); (window as unknown as { __endDrag: (o: unknown) => void }).__endDrag({ kind: "outside", x: 1200, y: 300 }); });
  await main.mouse.up();
  if (NEW) {
    await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBe(1);
    const space = String((await calls(main, "window_detach_space"))[0]!.space);
    const torn = await openWindow(context, "space-1"); await torn.setViewportSize({ width: 1000, height: 700 });
    await torn.goto(`/?space=${encodeURIComponent(space)}`); await expect(tabOf(torn, ids[0]!).first()).toBeAttached({ timeout: 15_000 });
    await expect(rowOf(main, NAMES[0]!).locator("[data-elsewhere]")).toBeVisible({ timeout: 15_000 });
    await quiet(torn); await torn.screenshot({ path: `${DIR}/drag-2-window.png` });
  }
  await main.mouse.move(900, 700); await quiet(main); await main.screenshot({ path: `${DIR}/drag-2.png` });
});
test("elsewhere", async ({ context }) => {
  const main = await openWindow(context, "main"); await goToApp(main);
  await rowOf(main, NAMES[1]!).click();
  let other;
  if (NEW) {
    await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), ids[0]!);
    await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBe(1);
    other = await openWindow(context, "space-1"); await other.goto(`/?space=${encodeURIComponent(String((await calls(main, "window_detach_space"))[0]!.space))}`);
  } else {
    await rowOf(main, NAMES[0]!).click({ button: "right" }); await main.getByRole("menuitem", { name: "Apri in nuova finestra" }).click();
    await expect.poll(async () => (await calls(main, "window_detach")).length).toBe(1);
    other = await openWindow(context, "detach-1"); await other.goto(`/?topics=${ids[0]}`);
  }
  await expect(rowOf(main, NAMES[0]!).locator("[data-elsewhere]")).toBeAttached({ timeout: 15_000 });
  await main.mouse.move(900, 700); await main.mouse.move(920, 720); await quiet(main);
  await main.screenshot({ path: `${DIR}/elsewhere.png` });
});
