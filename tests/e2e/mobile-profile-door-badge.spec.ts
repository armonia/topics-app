/**
 * What the phone's Profile door says of the bell (MOBILE-CHROME-16).
 *
 * The home lost its top row and the bell moved into the Profile pane, so the
 * door still speaks for it: a corner badge (iOS tab bar) with what waits for an
 * answer, next to the load dot without covering it. The bell's total stays
 * inside the bell; with nothing to decide the door has a neutral dot at most.
 * The door's name carries both figures.
 *
 * @covers LAYOUT-02, MOBILE-CHROME-16
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { startFakeHub } from "./helpers/fake-hub";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";

hermetic(test);
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

const DOOR = '[data-testid="mobile-chrome-profile"]';

test("MOBILE-CHROME-16 — the Profile door shows what waits for an answer", async ({ page, request }) => {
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
    const badge = door.getByTestId("mobile-chrome-profile-count");
    // Read from the home, nothing opened.
    await expect(badge).toHaveAttribute("data-notification-count", String(n), { timeout: 20_000 });
    await expect(page.getByTestId("profile-home-tools")).toHaveCount(0);
    await expect(door).toHaveAttribute("aria-label", new RegExp(`\\b${n}\\b`));

    const d = (await door.boundingBox())!;
    const b = (await badge.boundingBox())!;
    const dot = (await door.getByTestId("connection-status").boundingBox())!;
    // Inside the door.
    expect(b.x).toBeGreaterThanOrEqual(d.x);
    expect(b.y).toBeGreaterThanOrEqual(d.y);
    expect(b.x + b.width).toBeLessThanOrEqual(d.x + d.width);
    expect(b.y + b.height).toBeLessThanOrEqual(d.y + d.height);
    // Not over the load dot.
    const overlap = b.x < dot.x + dot.width && dot.x < b.x + b.width && b.y < dot.y + dot.height && dot.y < b.y + b.height;
    expect(overlap, "badge and load dot must not overlap").toBe(false);

    const bar = (await page.getByTestId("mobile-chrome-bar").boundingBox())!;
    await page.screenshot({ path: "test-results/mobile-profile-door-badge-402.png", clip: { x: 0, y: bar.y - 8, width: 402, height: 874 - bar.y + 8 } });

    // The total is the bell's, inside the Profile pane.
    await expect((await openPhoneHomeTools(page)).getByTestId("inbox-button")).toBeVisible();
  } finally {
    await request.put(`${E2E_BASE}/api/app-settings`, { data: { dockCount: before.settings.dockCount } });
    await deleteTask(request, boardId, cardId).catch(() => {});
  }
});

for (const width of [390, 768, 1440]) {
  const phone = width < 768;
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: phone ? 844 : width === 768 ? 1024 : 900 }, hasTouch: phone, isMobile: phone });

    test("one card to decide and one alarm to read: the door counts one, the bell both", async ({ page, request }, testInfo) => {
      const now = Date.now(), hour = 3_600_000;
      const hub = await startFakeHub([], { quiet: true });
      // An account out of quota is an alarm of the bell that asks for no answer.
      hub.answersOverride = { pace: [
        { provider: "claude", account: "claude2@example.com", active: true, login: "ok", used: 9, elapsedPct: 40, pace: 0.2, fiveHour: { used: 4, resetsAt: now + hour }, status: "ok" },
        { provider: "codex", account: "codex1@example.com", active: true, login: "ok", used: 100, elapsedPct: 40, pace: 2.5, resetsAt: now + 72 * hour, fiveHour: { used: 20, resetsAt: now + 2 * hour }, status: "ok" },
      ] };
      const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-photo-profile-${width}`);
      await ensureBoardProject(request, boardId);
      const created = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: "Scegliere il colore della testata", status: "review" } });
      expect(created.ok(), await created.text()).toBe(true);
      const cardId = ((await created.json()) as { id: string }).id;
      try {
        await resetPaneStore(request, []);
        await page.goto("/");
        const badge = page.locator(phone ? '[data-testid="mobile-chrome-profile-count"]' : '[data-testid="inbox-count"]').first();
        await expect(badge).toHaveAttribute("data-notification-count", phone ? "1" : "2", { timeout: 30_000 });
        await page.screenshot({ path: testInfo.outputPath(`profile-${width}.png`) });
      } finally {
        await deleteTask(request, boardId, cardId).catch(() => {});
        await hub.close().catch(() => {});
      }
    });
  });
}
