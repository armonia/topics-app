/**
 * THE HOT QUOTA BADGE NAMES ITS PROVIDER (HUBBR-10).
 *
 * The badge on the card with your name takes the highest quota among the plans
 * in use. Two plans are in use here: Codex at 100% of its week and Claude, the
 * account in use, at 9%. The badge must say whose 100% it is («Codex
 * 100%»), its tooltip must also give the state of the other plan in use, and
 * a plan that is not in use stays out.
 *
 * The pictures of the sidebar card are taken at 390 and 1440 px
 * (`after-390.png`, `after-1440.png`); the «before» ones come from running this
 * same spec on the commit before the change.
 *
 * @covers HUBBR-10
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { canonicalTmpRoot } from "./helpers/test-server";
import { openMainChat, seedScene, type Scene } from "./helpers/shot-scene";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 120_000 });

const HOUR = 3_600_000;

/** Codex spent for the week, Claude (in use) at 9%, a spent Claude account that is not in use. */
function pace(now: number): Array<Record<string, unknown>> {
  return [
    { provider: "claude", account: "claude2@example.com", active: true, login: "ok", used: 9, elapsedPct: 40, pace: 0.2, fiveHour: { used: 4, resetsAt: now + HOUR }, status: "ok" },
    { provider: "codex", account: "codex1@example.com", active: true, login: "ok", used: 100, elapsedPct: 40, pace: 2.5, resetsAt: now + 3 * 24 * HOUR, fiveHour: { used: 20, resetsAt: now + 2 * HOUR }, status: "ok" },
    { provider: "claude", account: "finito@example.com", active: false, login: "ok", used: 100, status: "ok" },
  ];
}

/** The card with the name, whole, in the picture: the badge is inside it. */
async function cardShot(page: Page, name: string, path: string) {
  const badge = page.getByTestId("identity-hot-quota");
  await expect(badge).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  const card = page.getByTestId("identity-me-profile");
  const [cardBox, badgeBox] = await Promise.all([card.boundingBox(), badge.boundingBox()]);
  expect(cardBox, `${name}: the card has a box`).not.toBeNull();
  // The words are inside the card, not clipped at its edge.
  expect(badgeBox!.x + badgeBox!.width, `${name}: the badge ends inside the card`).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 0.5);
  expect(badgeBox!.x, `${name}: the badge starts inside the card`).toBeGreaterThanOrEqual(cardBox!.x - 0.5);
  // The words are whole: the figures beside the badge step aside, the card does not grow.
  const clipped = await badge.locator("span").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(clipped, `${name}: the badge text is not cut`).toBe(false);
  await page.screenshot({ path });
}

test.describe("hot quota badge", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-hot-quota-provider-${Date.now().toString(36)}`);
    hub = await startFakeHub();
    hub.answersOverride = { pace: pace(Date.now()) };
  });
  test.afterAll(async ({ request }) => {
    await hub?.close();
    await scene?.cleanup(request);
  });

  test("Codex at 100% and Claude at 9%: the badge says Codex, the tooltip keeps Claude readable, 390 and 1440 px", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openMainChat(page, scene!);
    const badge = page.getByTestId("identity-hot-quota");
    await expect(badge).toHaveText("Codex 100%", { timeout: 20_000 });
    const title = await page.getByTestId("identity-me-profile").getAttribute("title");
    expect(title ?? "").toContain("Codex codex1@example.com");
    expect(title ?? "").toContain("Claude claude2@example.com 9%");
    expect(title ?? "", "a plan not in use stays out").not.toContain("finito@example.com");
    await cardShot(page, "1440", testInfo.outputPath("after-1440.png"));

    // The phone: the sidebar is the home, and the card is the Profile door of
    // the bottom row, a fifth of the width. It draws the figure alone; the
    // provider is in the door's name and tooltip (`profileDoor`).
    await page.setViewportSize({ width: 390, height: 844 });
    const door = page.getByTestId("mobile-chrome-profile");
    await expect(door.getByTestId("mobile-chrome-hot-quota")).toHaveText("100%", { timeout: 20_000 });
    const doorTitle = await door.getAttribute("title");
    expect(doorTitle ?? "", "390: the door's name says whose 100% it is").toContain("Codex codex1@example.com");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath("after-390.png") });
  });
});
// scratch: run me
