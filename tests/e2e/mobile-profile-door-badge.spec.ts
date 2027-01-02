/**
 * What the phone's Profile door says of the bell that lives behind it: in amber
 * how many things wait for the person, the bell's own number; a neutral dot when
 * nothing waits and there is something to read; nothing when the bell is empty.
 *
 * @covers LAYOUT-02, MOBILE-CHROME-16
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { startFakeHub } from "./helpers/fake-hub";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";

hermetic(test);
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const door = (page: Page) => page.getByTestId("mobile-chrome-profile");
const count = (page: Page) => door(page).getByTestId("mobile-chrome-profile-count");
/** With no chat stopped the door beside is the bell's, and the number is on it alone. */
const beside = (page: Page) => page.getByTestId("mobile-chrome-waiting").locator("[data-notification-count]");
const dot = (page: Page) => door(page).getByTestId("mobile-chrome-profile-dot");

test("the door says what waits for the person, a dot for the rest, nothing for an empty bell", { annotation: { type: "spec", description: "MOBILE-CHROME-16" } }, async ({ page, request }, testInfo) => {
  const now = Date.now(), hour = 3_600_000;
  // A hub of its own: the server keeps what the last one said.
  const hub = await startFakeHub([], { quiet: true });
  const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-profile-door-badge`);
  await ensureBoardProject(request, boardId);
  let card = "";
  const shoot = async (name: string) => {
    const bar = (await page.getByTestId("mobile-chrome-bar").boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(`profile-door-${name}.png`), clip: { x: 0, y: bar.y - 8, width: 390, height: 844 - bar.y + 8 } });
  };
  try {
    await resetPaneStore(request, []);
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as { attesa?: { data?: { items?: unknown[] } } };
      return snap.attesa?.data?.items?.length;
    }, { timeout: 30_000 }).toBe(0);

    await page.goto("/");
    await expect(door(page)).toBeVisible();
    await expect(count(page)).toHaveCount(0);
    await expect(dot(page)).toHaveCount(0);
    await shoot("empty");

    // An account out of quota is for the bell's «Other»: it asks for no answer.
    hub.answersOverride = { pace: [
      { provider: "claude", account: "claude2@example.com", active: true, login: "ok", used: 9, elapsedPct: 40, pace: 0.2, fiveHour: { used: 4, resetsAt: now + hour }, status: "ok" },
      { provider: "codex", account: "codex1@example.com", active: true, login: "ok", used: 100, elapsedPct: 40, pace: 2.5, resetsAt: now + 72 * hour, fiveHour: { used: 20, resetsAt: now + 2 * hour }, status: "ok" },
    ] };
    await page.reload();
    await expect(dot(page)).toBeVisible({ timeout: 60_000 });
    await expect(count(page)).toHaveCount(0);
    await shoot("other");

    const created = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: "Pick the colour of the header", status: "review", humanAsk: "Do you want it blue or green?", humanAskClass: "visual" } });
    expect(created.ok(), await created.text()).toBe(true);
    card = ((await created.json()) as { id: string }).id;
    await page.reload();
    await expect(beside(page)).toBeVisible({ timeout: 30_000 });
    await expect(count(page)).toHaveCount(0);
    await expect(dot(page)).toHaveCount(0);
    await shoot("waits");
    const n = (await beside(page).getAttribute("data-notification-count"))!;
    // In words too: what waits, and what is only to read.
    await expect(door(page)).toHaveAttribute("aria-label", new RegExp(`\\b${n}\\b.*\\d`));
    // The very number of the bell behind the door.
    await openPhoneHomeTools(page);
    await expect(page.getByTestId("profile-home-tools").getByTestId("inbox-count")).toHaveAttribute("data-notification-count", n);
  } finally {
    if (card) await deleteTask(request, boardId, card).catch(() => {});
    await hub.close().catch(() => {});
  }
});
