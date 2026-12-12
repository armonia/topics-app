import { test, expect, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
const SIDE_TABS = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
test.use({ viewport: { width: 1440, height: 900 }, storageState: SIDE_TABS });
const cells = (page: Page) => page.locator("[data-split-card]");
const row = (page: Page, name: string) => page.locator(`[role="treeitem"][aria-label="${name}"]`).first();

async function record(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __ev: string[] };
    w.__ev = [];
    for (const t of ["dragstart", "dragenter", "dragover", "dragleave", "drop", "dragend"]) {
      window.addEventListener(t, (e) => {
        const d = e as DragEvent; const el = d.target as HTMLElement;
        const id = el?.closest?.("[data-testid],[data-split-card],[data-grid-split-overlay]");
        w.__ev.push(`${t}@${Math.round(d.clientX)},${Math.round(d.clientY)} ${el?.tagName} ${id?.getAttribute("data-testid") ?? id?.getAttribute("data-grid-split-overlay") ?? (id?.hasAttribute("data-split-card") ? "card" : "")}`);
      }, true);
    }
  });
}
const dump = async (page: Page, tag: string) => {
  const ev = await page.evaluate(() => (window as unknown as { __ev: string[] }).__ev.splice(0));
  const overlays = await page.evaluate(() => [...document.querySelectorAll("[data-grid-split-overlay]")].map((e) => e.getAttribute("data-grid-split-overlay")));
  console.log(`DIAG ${tag} overlays=${JSON.stringify(overlays)} events(${ev.length}):\n  ${ev.join("\n  ")}`);
};

test("drag diag", async ({ page, request }) => {
  const stamp = Date.now();
  const a = await createTopic(request, `diag-A-${stamp}`);
  const b = await createTopic(request, `diag-B-${stamp}`);
  try {
    await resetPaneStore(request, [a.id, b.id]);
    await goToApp(page);
    await expect(row(page, b.name)).toBeVisible({ timeout: 20_000 });
    await record(page);
    const src = (await row(page, b.name).boundingBox())!;
    const main = (await cells(page).first().boundingBox())!;
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
    await page.mouse.down();
    await page.mouse.move(src.x + src.width / 2 + 12, src.y + src.height / 2 + 6, { steps: 4 });
    await page.mouse.move(main.x + main.width - 24, main.y + main.height / 2, { steps: 12 });
    await page.waitForTimeout(300);
    await dump(page, "first-before-up");
    await page.mouse.up();
    await page.waitForTimeout(1000);
    await dump(page, `first-after-up cells=${await cells(page).count()}`);

    const from = (await row(page, a.name).boundingBox())!;
    const right = (await cells(page).last().boundingBox())!;
    const left = (await cells(page).first().boundingBox())!;
    console.log(`DIAG geometry left=${JSON.stringify(left)} right=${JSON.stringify(right)} from=${JSON.stringify(from)}`);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2 + 6, { steps: 4 });
    const tx = right.x + right.width / 2, ty = right.y + right.height / 3;
    const sx = from.x + from.width / 2 + 12, sy = from.y + from.height / 2 + 6;
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(sx + (tx - sx) * i / 12, sy + (ty - sy) * i / 12);
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(300);
    await dump(page, "second-at-target");
    await page.mouse.move(tx + 2, ty + 2);
    await page.mouse.move(tx, ty);
    await page.waitForTimeout(300);
    await dump(page, "second-after-jiggle");
    await page.mouse.up();
    await page.waitForTimeout(500);
    await dump(page, `second-after-up cells=${await cells(page).count()}`);
  } finally {
    await deleteTopic(request, a.id).catch(() => {});
    await deleteTopic(request, b.id).catch(() => {});
  }
});
