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
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { sessionKeyOf } from "./helpers/attention";
import { seedMessage } from "./helpers/seed-messages";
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

test("five chats on top: each one opens, and the press lands in the chat", async ({ page, request }, testInfo) => {
  const names = ["Prices and discounts for January", "Cart page on the phone", "Order confirmation email", "Product sheets to translate", "Checkout with the keyboard only"];
  const chats: { id: string; name: string }[] = [];
  const before = (await (await request.get(`${E2E_BASE}/api/app-settings`)).json()) as { settings: { dockCount: string | null } };
  try {
    for (const name of names) {
      const { id } = await createTopic(request, name);
      chats.push({ id, name });
      await seedMessage(request, { sessionKey: await sessionKeyOf(request, id), role: "assistant", content: `Which one, for ${name}?` });
    }
    expect((await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: "needs-you" } })).ok()).toBe(true);
    // Which chats ask is staged on the answer: a live question would need five turns of a model.
    const since = Date.now() - 3_600_000;
    await page.route("**/api/needs-you", (route) => route.fulfill({ json: chats.map((c, i) => ({
      key: `topic:${c.id}`, source: "chat", title: c.name, reason: "chat", class: null, due: null, since: since + i * 60_000, link: null, taskId: null,
    })) }));
    for (const width of [1440, 390]) {
      await resetPaneStore(request, []);
      await page.setViewportSize({ width, height: width < 800 ? 844 : 900 });
      await page.goto("/");
      const bell = await inboxBell(page);
      await bell.click();
      const rows = page.getByTestId("inbox-panel").getByTestId("bell-row");
      await expect(rows).toHaveCount(5, { timeout: 20_000 });
      for (let i = 0; i < 5; i++) await expect(rows.nth(i).getByTestId("bell-open")).toBeVisible();
      // Outlined at rest: the names weigh more than the buttons. Filled on the aimed row alone.
      const filled = () => rows.getByTestId("bell-open").evaluateAll((els) => {
        const probe = document.body.appendChild(Object.assign(document.createElement("i"), { className: "bg-primary" }));
        const full = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return els.flatMap((el, i) => (getComputedStyle(el).backgroundColor === full ? [i] : []));
      });
      await page.mouse.move(0, 0);
      await expect.poll(filled, "no button is filled at rest").toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`five-chats-${width}.png`) });
      if (width >= 800) {
        await rows.nth(2).locator("[data-inbox-row]").hover();
        await expect.poll(filled, "the row under the pointer").toEqual([2]);
        await page.screenshot({ path: testInfo.outputPath(`five-chats-${width}-aimed.png`) });
        await page.mouse.move(0, 0);
        await page.keyboard.press("ArrowDown");
        await expect.poll(async () => (await filled()).length, "the row of the keyboard").toBe(1);
      }
      await rows.nth(1).getByTestId("bell-open").click();
      await expect(page.getByTestId("inbox-panel")).toHaveCount(0);
      await expect(page.locator('[data-testid="chat-message"]:visible').filter({ hasText: `Which one, for ${names[1]}?` })).toBeVisible({ timeout: 20_000 });
    }
  } finally {
    await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: before.settings.dockCount } });
    for (const c of chats) await deleteTopic(request, c.id).catch(() => {});
  }
});
