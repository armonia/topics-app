/**
 * No number on the phone's Profile door (MOBILE-CHROME-07): on the face it read
 * as something about the profile. The bell inside the Profile pane says it.
 *
 * @covers LAYOUT-02
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask } from "./helpers/api-fixtures";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

const DOOR = '[data-testid="mobile-chrome-profile"]';

test("the count is on the bell inside Profile, never on the face", { annotation: { type: "spec", description: "MOBILE-CHROME-16" } }, async ({ page, request }) => {
  const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-profile-door-badge`);
  await ensureBoardProject(request, boardId);
  const created = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: "Review the door badge", status: "review" } });
  expect(created.ok(), await created.text()).toBe(true);
  const cardId = ((await created.json()) as { id: string }).id;
  const before = (await (await request.get(`${E2E_BASE}/api/app-settings`)).json()) as { settings: { dockCount: string | null } };
  try {
    expect((await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: "needs-you" } })).ok()).toBe(true);
    await page.goto("/");
    const rows = (await (await request.get(`${E2E_BASE}/api/needs-you`)).json()) as unknown[];
    const n = rows.length;
    expect(n, "the seeded card must be a notification").toBeGreaterThan(0);

    const door = page.locator(DOOR);
    // The ledger has arrived once the bell of the pane says it; then the face is read.
    await door.click();
    await expect(page.getByTestId("profile-home-tools").getByTestId("inbox-count")).toHaveText(String(n), { timeout: 20_000 });
    await expect(door.locator("[data-notification-count]")).toHaveCount(0);
    await expect(door).not.toHaveAttribute("aria-label", /\d/);
    // Nor a dot: only the face.
    await expect(door.locator(".rounded-full:not(img):not(.font-semibold)")).toHaveCount(0);

    const bar = (await page.getByTestId("mobile-chrome-bar").boundingBox())!;
    await page.screenshot({ path: "test-results/mobile-profile-door-badge-402.png", clip: { x: 0, y: bar.y - 8, width: 402, height: 874 - bar.y + 8 } });
  } finally {
    await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: before.settings.dockCount } });
    await deleteTask(request, boardId, cardId).catch(() => {});
  }
});
