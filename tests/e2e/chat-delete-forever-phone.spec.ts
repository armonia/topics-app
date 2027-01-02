/**
 * «Delete forever» on a phone: a long press on the row offers it, for an
 * archived chat too. Same proof after a restart as the desktop spec.
 *
 * @nightly: it restarts the shared test server.
 * @covers CHAT-DELETE-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { dialog, expectGoneAfterRestart, expectUntouched, row, seed } from "./helpers/chat-delete";
import { beat } from "./helpers/evidence";
import { longPress } from "./helpers/long-press";
import { SIDEBAR_SELECTOR } from "./helpers/surfaces";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";

const PHONE = { width: 402, height: 874 };
hermetic(test);
test.use({ viewport: PHONE, hasTouch: true, isMobile: true, video: videoAt("on", PHONE) });

test("a long press offers it, for an archived chat too", async ({ page, request }) => {
  test.setTimeout(180_000);
  test.info().annotations.push({ type: "spec", description: "CHAT-DELETE-01" });
  const s = await seed(request, "tel");
  // The second half runs on an archived chat: the menu offers it there too.
  const openDrawer = async () => {
    await page.locator(SIDEBAR_SELECTOR).waitFor({ state: "attached", timeout: 20_000 });
    const box = await page.locator(SIDEBAR_SELECTOR).boundingBox();
    if (!box || box.width === 0 || box.x + box.width <= 0) await page.keyboard.press("ControlOrMeta+b");
    await expect.poll(async () => Math.round((await page.locator(SIDEBAR_SELECTOR).boundingBox())?.x ?? -999)).toBe(0);
    await expect(row(page, s.gone.name)).toBeVisible({ timeout: 15_000 });
  };
  const item = `[role="treeitem"][aria-label="${s.gone.name}"]`;
  await page.goto("/");
  await openDrawer();
  const entry = page.getByRole("menuitem", { name: "Elimina per sempre" });
  await longPress(page, item);
  await beat(page);
  await entry.click();
  await expect(dialog(page)).toContainText(s.gone.name);
  await beat(page, 2500);
  await dialog(page).getByRole("button", { name: "Annulla" }).click();
  await expectUntouched(request, s);

  expect((await request.delete(`${E2E_BASE}/api/topics/${s.gone.id}`)).ok()).toBe(true);
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: true, expandedNodes: [], pinnedItems: [], pinnedLayout: [] } });
  await page.reload();
  await openDrawer();
  await longPress(page, item);
  await expect(page.getByRole("menuitem", { name: "Ripristina" })).toBeVisible();
  await beat(page);
  await entry.click();
  await expect(dialog(page)).toContainText(s.gone.name);
  await beat(page);
  await dialog(page).getByRole("button", { name: "Elimina per sempre" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, s.gone.name)).toHaveCount(0);
  await expectGoneAfterRestart(request, s, { cardKept: true });
});
