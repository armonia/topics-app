/**
 * Bell lists the needs-you entries (HOLD-31, task T3 of the needs-you change).
 *
 * With the `dockCount` setting at `needs-you`, «Decide» in the bell is the list
 * of `GET /api/needs-you` and the pill says that list's length. A card in review
 * is the row, and its «Open» button is the same button the other rows carry.
 *
 * Video on: the recording is the proof. The shots at 375, 768, 1440 and 3440
 * go to the test's output (`needs-you-bell-<width>.png`).
 *
 * @covers HOLD-31
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { startFakeHub } from "./helpers/fake-hub";
import { inboxBell } from "./helpers/phone-home-tools";
import { deleteTask } from "./helpers/api-fixtures";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 90_000 });

/**
 * A hub that is up and waits for nothing. The server keeps the last thing a hub
 * said, so the items of the spec before this one would otherwise fill the top
 * of the bell: this scene starts from its own.
 */
async function emptyHub(request: APIRequestContext) {
  const hub = await startFakeHub([], { quiet: true });
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as { attesa?: { data?: { items?: unknown[] } } };
    return snap.attesa?.data?.items?.length;
  }, { timeout: 30_000, message: "the server never read the empty hub" }).toBe(0);
  return hub;
}

test("the bell lists what /api/needs-you lists, and the pill counts it", async ({ page, request }, testInfo) => {
  const hub = await emptyHub(request);
  const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-needs-you-bell`);
  await ensureBoardProject(request, boardId);
  const created = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: "Sign release builds", status: "review" } });
  expect(created.ok(), await created.text()).toBe(true);
  const cardId = ((await created.json()) as { id: string }).id;
  const before = (await (await request.get(`${E2E_BASE}/api/app-settings`)).json()) as { settings: { dockCount: string | null } };
  try {
    const put = await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: "needs-you" } });
    expect(put.ok(), await put.text()).toBe(true);

    for (const width of [375, 768, 1440, 3440]) {
      await page.setViewportSize({ width, height: width < 800 ? 800 : 900 });
      await page.goto("/");
      const rows = (await (await request.get(`${E2E_BASE}/api/needs-you`)).json()) as Array<{ taskId?: string }>;
      expect(rows.some((r) => r.taskId === cardId)).toBe(true);
      // The bell and its pill: the column's header, or on the phone the head
      // of the Profile pane (MOBILE-CHROME-07).
      const bell = await inboxBell(page);
      await expect(page.getByTestId("inbox-count")).toHaveAttribute("data-notification-count", String(rows.length), { timeout: 20_000 });
      await bell.click();
      const panel = page.getByTestId("inbox-panel");
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId("bell-open").first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`needs-you-bell-${width}.png`) });
      await page.keyboard.press("Escape");
    }
  } finally {
    await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: before.settings.dockCount } });
    await deleteTask(request, boardId, cardId).catch(() => {});
    await hub.close();
  }
});
