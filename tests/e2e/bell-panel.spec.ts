/**
 * The bell panel: five rows on top, folded groups, «Other», finished chats in
 * History. Fake data only: the hub is helpers/fake-hub.ts and nothing real is
 * ever closed. The one number (pill, tab, sections) is asserted in every state,
 * and each state is shot at 1440 and 390.
 * The silent hub (band, «+» on the number, silent from the start of a window) is
 * checked without a browser: `InboxPanel.hubSilent.test.tsx` and
 * `useBellHub.recovery.test.tsx`; its arrival in an open panel in `hub-off.spec.ts`.
 *
 * @covers HUBBR-06
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { deleteTask } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { startFakeHub, type FakeHubItem } from "./helpers/fake-hub";
import { forgetHubItems } from "./helpers/forget-hub-items";
import { inboxBell } from "./helpers/phone-home-tools";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 240_000 });

const DAY = 86_400_000;
const panel = (page: Page) => page.getByTestId("inbox-panel");
const item = (n: number, ageDays: number): FakeHubItem => ({ id: `fake-${n}`, tipo: "decisione", title: `Sample decision ${n}`, at: Date.now() - ageDays * DAY });

/** Pill, «Now» tab, and the sections added up: the same number, or the test is red. */
async function oneNumber(page: Page): Promise<number> {
  const read = async () => {
    const counts = await panel(page).locator('[data-testid="inbox-waiting"], [data-testid="bell-failed"], [data-testid="bell-then"]').evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.count)));
    const sum = counts.reduce((a, b) => a + b, 0);
    const tab = panel(page).getByTestId("inbox-now-count");
    const shown = (await tab.count()) ? Number.parseInt(await tab.innerText(), 10) : 0;
    return sum === shown ? sum : -1;
  };
  await expect.poll(read).toBeGreaterThanOrEqual(0);
  return read();
}

async function open(page: Page): Promise<void> {
  await (await inboxBell(page)).click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByTestId("inbox-panel-now")).toBeVisible();
}

/** The panel at the four looks the board asks for. */
async function shoot(page: Page, name: string, ready: string, out: (file: string) => string): Promise<void> {
  // The pictures are taken three hours later, so the rows have an age to show.
  await page.clock.setSystemTime(Date.now() + 3 * 3_600_000);
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    for (const scheme of ["dark", "light"] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/");
      await open(page);
      await expect(panel(page).getByTestId(ready)).toBeVisible({ timeout: 60_000 });
      await page.screenshot({ path: out(`${name}-${width}-${scheme}.png`) });
      // On a phone the row's button sits beside the text, not under it.
      const rows = panel(page).locator('[data-testid="inbox-waiting"] li').filter({ has: page.getByTestId("bell-open") });
      if (width === 390 && (await rows.count())) {
        const row = (await rows.first().boundingBox())!;
        const button = (await rows.first().getByTestId("bell-open").boundingBox())!;
        expect(button.x).toBeGreaterThan(row.x + row.width / 2);
        expect(row.height).toBeLessThanOrEqual(96);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      await page.keyboard.press("Escape");
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
}

for (const whole of [false, true]) {
test(`five on top, groups, «Other», still-valid closed by hand, 200 rows${whole ? " @nightly @webkit-only" : ""}`, async ({ page, request }, testInfo) => {
  const out = (file: string) => testInfo.outputPath(file);
  const hub = await startFakeHub();
  const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-bell-panel/acme-web`);
  const cards: string[] = [];
  let up = true;
  try {
    hub.items.splice(0, hub.items.length, item(1, 1), item(2, 2), item(3, 3), item(8, 20), item(9, 30));
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await ensureBoardProject(request, boardId);
    for (const [cls, ask] of [["money", "Do I pay the yearly plan?"], ["people", "Ask the client for the files?"], ["public", "Do I publish the release notes?"], ["irreversible", "Do I delete the old backups?"], ["visual", "Is the new header right?"], ["visual", "Is the empty state right?"], ["decision", "Which library draws the charts?"]] as const) {
      const made = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: `Sample card ${cls} ${cards.length}`, status: "todo" } });
      expect(made.ok(), await made.text()).toBe(true);
      const id = ((await made.json()) as { id: string }).id;
      cards.push(id);
      // A delivery, not a card born in review: that is what stamps `reviewAt`, the age of the row.
      const delivered = await request.patch(`${E2E_BASE}/api/boards/${boardId}/tasks/${id}`, { data: { status: "review", human_ask: ask, human_ask_class: cls } });
      expect(delivered.ok(), await delivered.text()).toBe(true);
    }

    await open(page);
    const waiting = panel(page).getByTestId("inbox-waiting");
    await expect(waiting).toContainText("Do I pay the yearly plan?", { timeout: 60_000 });
    await expect(waiting.locator("li")).toHaveCount(5, { timeout: 60_000 });
    await expect(panel(page).getByTestId("bell-group-decisions")).toBeVisible({ timeout: 60_000 });
    const total = await oneNumber(page);
    await expect(page.getByTestId("inbox-count")).toHaveAttribute("data-notification-count", String(total));
    await expect(panel(page)).not.toContainText("Which library draws the charts?");
    // The number never rises above its button (the window's edge cut it) and leaves the bell in sight.
    const chip = (await page.getByTestId("inbox-count").boundingBox())!;
    const button = (await page.getByTestId("inbox-button").boundingBox())!;
    const glyph = (await page.getByTestId("inbox-button").locator("svg").boundingBox())!;
    expect(chip.y).toBeGreaterThanOrEqual(button.y);
    expect(chip.x).toBeGreaterThan(glyph.x + glyph.width / 3);
    await page.keyboard.press("Escape");
    await shoot(page, "resting", "bell-group-decisions", out);

    // «Other» open, «still valid?»: only the ticked one closes, and only on the press.
    await page.goto("/");
    await open(page);
    await panel(page).getByTestId("bell-other-toggle").click();
    await panel(page).getByTestId("bell-group-stale").getByTestId("bell-fold").click();
    const stale = panel(page).getByTestId("bell-stale");
    await expect(stale.getByTestId("bell-stale-row")).toHaveCount(2);
    await expect(stale.getByTestId("bell-stale-close")).toHaveCount(0);
    expect(hub.posts.filter((p) => p.kind === "chiudi")).toEqual([]);
    await stale.getByRole("checkbox").first().check();
    await page.screenshot({ path: out("still-valid-1440-dark.png") });
    await stale.getByTestId("bell-stale-close").click();
    await expect(stale.getByTestId("bell-stale-row")).toHaveCount(1, { timeout: 30_000 });
    expect(hub.posts.filter((p) => p.kind === "chiudi")).toEqual([{ kind: "chiudi", ref: "fake-9" }]);
    await panel(page).getByTestId("inbox-tab-history").click();
    await page.screenshot({ path: out("history-1440-dark.png") });
    await page.keyboard.press("Escape");

    hub.items.splice(0, hub.items.length, ...Array.from({ length: 200 }, (_, n) => item(100 + n, 1)));
    await page.goto("/");
    await expect.poll(async () => Number(await page.getByTestId("inbox-count").getAttribute("data-notification-count")), { timeout: 90_000 }).toBeGreaterThanOrEqual(206);
    await open(page);
    expect(await oneNumber(page)).toBeGreaterThanOrEqual(206);
    const recent = panel(page).getByTestId("bell-group-decisions");
    await recent.getByTestId("bell-fold").click();
    await expect(recent.locator("li")).toHaveCount(Number(await recent.getAttribute("data-count")));
    await page.keyboard.press("Escape");
    await shoot(page, "two-hundred", "bell-group-decisions", out);
    if (!whole) return;

    // The hub goes silent: it says so, and the number is marked as partial.
    await page.goto("/");
    await open(page);
    await hub.close();
    up = false;
    await expect(panel(page).getByTestId("bell-hub-down")).toBeVisible({ timeout: 90_000 });
    await expect(panel(page).getByTestId("inbox-now-count")).toContainText("+");
    await expect(panel(page).getByTestId("inbox-empty")).toHaveCount(0);
    await oneNumber(page);
    // Silent from the start: a reload reads nothing from the hub, and still says so.
    await page.goto("/");
    await open(page);
    await expect(panel(page).getByTestId("bell-hub-down")).toBeVisible({ timeout: 90_000 });
    await expect(panel(page).getByTestId("inbox-now-count")).toContainText("+");
    await page.screenshot({ path: out("hub-silent-1440-dark.png") });
  } finally {
    if (up) await hub.close();
    // The 200 rows would wait in the bell of every spec that runs after this one.
    await forgetHubItems();
    for (const id of cards) await deleteTask(request, boardId, id).catch(() => {});
  }
});
}

test("nothing waits: one line, at both widths", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await shoot(page, "empty", "inbox-empty", (file) => testInfo.outputPath(file));
});
