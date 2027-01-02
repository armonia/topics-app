/**
 * A QUOTA THAT RUNS OUT IS SAID BY THE BELL, WHERE THERE IS NO TRAY (HUBBR-10).
 *
 * Until 23/12 the card with your name and the phone's profile door carried the
 * highest quota. They no longer do: one fact, one place. What this proves is
 * that nothing went silent with them, in a browser at 1440 px and on a phone at
 * 390 px, neither of which has the tray: with Codex at 100% of its week the
 * bell keeps it under «Other», out of its number, and its row names the provider and says
 * the week is over. Claude, in use at 9%, and a spent account not in use stay out.
 *
 * @covers HUBBR-06
 * @covers HUBBR-10
 */
import { expect, test, type Page } from "@playwright/test";
import { OPEN_INBOX_EVENT } from "../../client/src/lib/inboxEvents";
import { hermetic } from "./fixtures/hermetic";
import { showPhoneBar } from "./helpers/phone-column";
import { goToApp } from "./helpers";
import { openOther } from "./helpers/bell-panel";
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

test.describe("a spent quota", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-hot-quota-provider-${Date.now().toString(36)}`);
    // Quiet: nothing else waits, so a number on the bell would be the quota's.
    hub = await startFakeHub([], { quiet: true });
    hub.answersOverride = { pace: pace(Date.now()) };
  });
  test.afterAll(async ({ request }) => {
    await hub?.close();
    await scene?.cleanup(request);
  });

  /** A quota asks nothing now: under «Other», out of the bell's number (NOTIF-ONE-02). Its row says whose it is and that it is over. */
  async function bellSaysIt(page: Page, open: () => Promise<void>) {
    await open();
    await openOther(page, "quota");
    const quota = page.getByTestId("inbox-panel").getByTestId("bell-group-quota").getByTestId("bell-row");
    await expect(quota).toHaveCount(1, { timeout: 15_000 });
    await expect(quota).toContainText("Codex: settimana finita");
    await expect(quota.getByTestId("bell-quota")).toHaveAttribute("data-pct", "100");
    await expect(page.getByTestId("inbox-count")).toHaveCount(0);
  }

  test("Codex at 100%: the card and the phone's door stay quiet, the bell says it at 1440 and 390 px", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openMainChat(page, scene!);
    await bellSaysIt(page, () => page.getByTestId("inbox-button").click());
    const card = page.getByTestId("identity-me-profile");
    await expect(card).not.toContainText("Codex");
    await expect(card).not.toHaveAttribute("title", /Quota/);
    // The figures no longer step aside for a badge.
    await expect(card.getByTestId("figure-fps")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("after-1440.png") });
    await page.keyboard.press("Escape");

    await page.setViewportSize({ width: 390, height: 844 });
    // The window narrowed on a chat: the row is behind the column there.
    await showPhoneBar(page);
    const door = page.getByTestId("mobile-chrome-profile");
    await expect(door).not.toContainText("%");
    // The face carries no number (MOBILE-CHROME-07): the bell inside the Profile pane does.
    await door.click();
    await bellSaysIt(page, () => page.getByTestId("inbox-button").click());
    await page.screenshot({ path: testInfo.outputPath("after-390.png") });
  });
});
