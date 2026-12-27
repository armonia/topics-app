/** Pictures of the rows (`ROW_SHOTS=<dir>`), on whichever bundle the suite serves. Not a check: it runs only when asked. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { dropRowScene, openRowScene, PHOTOS, RECIPES, ROWS, seedRowScene, STUDIO, type RowScene } from "./helpers/row-scene";
import { waitForLayoutSettled } from "./helpers/layout";

hermetic(test);
const SHOTS = process.env.ROW_SHOTS;
test.skip(!SHOTS, "pictures only on request");
test.describe.configure({ mode: "serial", timeout: 180_000 });
let scene: RowScene;
test.beforeAll(async ({ request }) => { mkdirSync(SHOTS!, { recursive: true }); scene = await seedRowScene(request); });
test.afterAll(async ({ request }) => { if (scene) await dropRowScene(request, scene); });

const SOBER = ".ask-ground { display: none !important; }";
const VIEWS = [
  { name: "computer", width: 1440, height: 900, touch: false },
  { name: "tablet-834", width: 834, height: 1194, touch: true },
  { name: "tablet-1194", width: 1194, height: 834, touch: true },
  { name: "telefono", width: 390, height: 844, touch: true },
] as const;

for (const view of VIEWS) for (const theme of ["dark", "light"] as const) {
  test(`${view.name} ${theme}`, async ({ browser, request }) => {
    test.skip(!!process.env.ROW_ONLY && !`${view.name}-${theme}`.match(new RegExp(process.env.ROW_ONLY)), "not asked");
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch, deviceScaleFactor: 3, colorScheme: theme });
    const page = await context.newPage();
    try {
      await openRowScene(page, request, scene);
      const family = page.getByRole("treeitem", { name: ROWS.family, exact: true });
      await expect(family).toBeVisible({ timeout: 20_000 });
      const arrow = family.getByTestId("subagents-accordion");
      if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
      // The press on the arrow leaves its focus there, and a focused row shows its commands.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const column = page.locator('[aria-label="Topics sidebar"]');
      const shoot = async (name: string) => {
        await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
        await column.screenshot({ path: join(SHOTS!, `${view.name}-${theme}${name}.png`) });
      };
      await page.mouse.move(view.width - 5, view.height - 5);
      await page.waitForTimeout(1200);
      await shoot("");
      const style = await page.addStyleTag({ content: SOBER });
      await shoot("-b");
      const rows = async (suffix: string) => {
        if (view.name !== "computer") return;
        for (const [key, name] of Object.entries(ROWS)) await page.getByRole("treeitem", { name, exact: true }).screenshot({ path: join(SHOTS!, `riga-${theme}-${key}${suffix}.png`) });
        for (const project of [STUDIO, RECIPES, PHOTOS]) await page.locator(`.row-card:has([data-testid="project-toggle-${project}"])`).screenshot({ path: join(SHOTS!, `riga-${theme}-${project}${suffix}.png`) });
      };
      await rows("-b");
      await style.evaluate((el) => (el as HTMLElement).remove());
      await rows("");
      if (!view.touch && theme === "dark") {
        await family.hover();
        await page.waitForTimeout(300);
        await shoot("-hover");
      }
    } finally { await context.close(); }
  });
}

test("pinned tiles", async ({ browser, request }) => {
  const pin = (ids: string[]) => request.put("/api/ui-state/sidebar-state", { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: ids, pinnedLayout: ids.length ? [{ keys: ids, widths: ids.map(() => 1 / ids.length) }] : [] } });
  await pin([scene.ids[ROWS.asks]!, scene.ids[ROWS.unread]!, scene.ids[ROWS.family]!]);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 3, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await openRowScene(page, request, scene);
    await page.mouse.move(1200, 400);
    await page.waitForTimeout(1200);
    await page.locator('[aria-label="Topics sidebar"]').screenshot({ path: join(SHOTS!, "fissate-dark.png") });
  } finally { await context.close(); await pin([]); }
});
