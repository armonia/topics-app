/**
 * Out of the window no zone inside it is lit: it promised a split while the
 * release opens a window, or does nothing on the web (WINDOW-01). With the real
 * mouse, so the events are the browser's own.
 *
 * @covers WINDOW-01
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { waitForLayoutSettled } from "./helpers/layout";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { rowOf, shot } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const NAMES = ["Menu: larghezze uguali", "Nuvola più realistica"];
const PROJECT = canonicalTmpDir("e2e-drag-outside");
const SIDES = {
  right: { near: [1380, 450], out: [1500, 450] },
  bottom: { near: [850, 860], out: [850, 960] },
  top: { near: [850, 60], out: [850, -60] },
  left: { near: [330, 450], out: [-60, 450] },
} as const;
let ids: string[] = [];

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  ids = [];
  for (const name of NAMES) ids.push((await createTopic(request, name)).id);
  await resetPaneStore(request, ids);
});
test.afterEach(async ({ request }) => {
  for (const id of ids) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(PROJECT));

/** What the page paints of a drag: zones, their label, the card at the pointer. */
const painted = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>("[data-grid-split-overlay], [data-full-row-zone], [data-row-gap-zone], [data-drag-preview]")]
    .filter((el) => getComputedStyle(el).opacity !== "0")
    .map((el) => el.dataset.gridSplitOverlay ?? el.getAttributeNames().find((n) => n.startsWith("data-"))));
const leaves = (page: Page) => page.locator("[data-split-leaf]").count();

async function lift(page: Page, what: Locator) {
  // On a page still being laid out the layout under the pointer is replaced, and
  // a still pointer sends nothing to the new one.
  await expect(page.getByText(/^(Comincia una conversazione|Descrivi questo progetto)$/).filter({ visible: true })).toHaveCount(1, { timeout: 15_000 });
  await waitForLayoutSettled(page);
  await page.evaluate(() => document.addEventListener("dragover", (e) => {
    document.documentElement.dataset.dragTypes = [...(e.dataTransfer?.types ?? [])].join(" ");
  }, true));
  const box = (await what.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + box.height / 2 + 6, { steps: 4 });
}

/** One event per step here: the last can be a `dragenter`, and only a `dragover`
 *  lights a zone. A real mouse repeats them. */
async function reach(page: Page, [x, y]: readonly [number, number]) {
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.move(x + 1, y + 1);
  // WebKit for Windows hides our types in a drag, so no zone can light there.
  const types = await page.evaluate(() => document.documentElement.dataset.dragTypes ?? "");
  test.skip(!types.includes("application/x-"), `this browser hides the types of a drag: «${types}»`);
}

for (const [side, { near, out }] of Object.entries(SIDES)) {
  test(`grid, ${side}: the zone goes out with the pointer and comes back with it`, async ({ page }) => {
    await goToApp(page);
    await rowOf(page, NAMES[1]!).click();
    await lift(page, rowOf(page, NAMES[0]!));
    await reach(page, near);
    await expect.poll(() => painted(page)).toContain(side);

    await page.mouse.move(out[0], out[1], { steps: 6 });
    await expect.poll(() => painted(page), { timeout: 3_000 }).toEqual([]);
    await shot(page, `outside-${side}`);

    await reach(page, near);
    await expect.poll(() => painted(page)).toContain(side);

    // On the web nothing opens out there, and nothing splits here.
    const before = await leaves(page);
    await page.mouse.move(out[0], out[1], { steps: 6 });
    await page.mouse.up();
    await expect(page.locator("[data-grid-split-overlay]")).toHaveCount(0);
    expect(await leaves(page)).toBe(before);
    await expect(rowOf(page, NAMES[0]!)).toBeVisible();
  });
}

test("inside a project the zone goes out too", async ({ page, request }) => {
  for (const name of ["Testi", "Foto"]) ids.push((await createTopic(request, name, { projectPath: PROJECT })).id);
  const inner = ids.slice(-2);
  await resetPaneStore(request, []);
  await seedProjectInnerChats(request, PROJECT, inner);
  await seedProjectPane(request, PROJECT);
  await goToApp(page);
  const tab = page.getByTestId("project-window").getByRole("tab").filter({ hasText: "Testi" }).first();
  await expect(tab).toBeVisible({ timeout: 15_000 });
  await lift(page, tab);
  const { near, out } = SIDES.right;
  await reach(page, near);
  await expect.poll(() => painted(page)).toContain("right");
  await page.mouse.move(out[0], out[1], { steps: 6 });
  await expect.poll(() => painted(page), { timeout: 3_000 }).toEqual([]);
  await reach(page, near);
  await expect.poll(() => painted(page)).toContain("right");
  await page.mouse.move(out[0], out[1], { steps: 6 });
  await page.mouse.up();
});

test("on the column no zone of the panes stays lit, and the card in hand does", async ({ page }) => {
  await goToApp(page);
  await rowOf(page, NAMES[1]!).click();
  await lift(page, rowOf(page, NAMES[0]!));
  await reach(page, SIDES.left.near);
  await expect.poll(() => painted(page)).toContain("left");
  await reach(page, [120, 500]);
  await expect.poll(() => painted(page), { timeout: 3_000 }).toEqual(["data-drag-preview"]);
  await reach(page, SIDES.left.near);
  await expect.poll(() => painted(page)).toContain("left");
  await page.mouse.up();
});

test("nothing blinks: the signal moves once at each border, and never in between", async ({ page }) => {
  await goToApp(page);
  await rowOf(page, NAMES[1]!).click();
  await lift(page, rowOf(page, NAMES[0]!));
  await page.evaluate(() => {
    const w = window as unknown as { turns: number };
    w.turns = 0;
    new MutationObserver((all) => { w.turns += all.length; }).observe(document.documentElement, { attributeFilter: ["data-drag-outside"] });
  });
  const turns = () => page.evaluate(() => (window as unknown as { turns: number }).turns);
  // Tab strip, message field, and along the edge itself.
  await page.mouse.move(700, 20, { steps: 10 });
  const from = await turns();
  for (const [x, y] of [[850, 500], [1438, 300], [1438, 700], [850, 898], [850, 2]] as const) await page.mouse.move(x, y, { steps: 10 });
  expect(await turns()).toBe(from);
  // Up and down the column is one move, and coming back another.
  for (const [x, y] of [[120, 300], [120, 700], [2, 500], [120, 60]] as const) await page.mouse.move(x, y, { steps: 10 });
  expect(await turns()).toBe(from + 1);
  await page.mouse.move(1380, 450, { steps: 10 });
  expect(await turns()).toBe(from + 2);
  for (let i = 1; i <= 3; i++) {
    await page.mouse.move(1500, 450, { steps: 4 });
    await expect.poll(turns).toBe(from + 1 + 2 * i);
    await page.mouse.move(1380, 450, { steps: 4 });
    await expect.poll(turns).toBe(from + 2 + 2 * i);
  }
  await page.mouse.up();
});
