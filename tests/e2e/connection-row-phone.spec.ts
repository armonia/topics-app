/**
 * The connection row on the phone: one pill through a whole drop and return.
 *
 * Reported on 10/12/2026 from the iPhone PWA (402x874): a drop walked through
 * different layouts («connessione persa», «server irraggiungibile», the step
 * bar) and the band jumped at each one. This walks every phase a real outage
 * passes through, with the socket routed by hand, and measures the pill at
 * each: the height must be the same number every time, and the pill never
 * covers the bottom bar (mobile-chrome-bar). The last phase is cachedData:
 * the socket is up but the topics read fails.
 *
 * @covers CONNECTION-PROGRESS-01
 */
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { videoAt } from "./video-evidence";
import { noticeBar, openNotices } from "./helpers/system-notice";

hermetic(test);

const PHONE = { width: 402, height: 874 };
test.use({ viewport: PHONE, hasTouch: true, isMobile: true, video: videoAt("on", PHONE) });

test("una caduta e il ritorno restano una riga sola, alta uguale in ogni fase", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  let blocked = false;
  let holdResync = false;
  let live: WebSocketRoute | null = null;
  let linked = false;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    if (blocked) { ws.close(); return; }
    const server = ws.connectToServer();
    server.onMessage((m) => {
      linked = true;
      const type = typeof m === "string" ? /"type":"([^"]+)"/.exec(m)?.[1] : undefined;
      // Hold the two resync milestones a moment, so steps 2 and 3 are on screen long enough to measure.
      if (holdResync && type === "welcome") setTimeout(() => ws.send(m), 1_500);
      else if (holdResync && type === "ui-state:init") setTimeout(() => ws.send(m), 3_000);
      else ws.send(m);
    });
    ws.onMessage((m) => server.send(m));
    live = ws;
  });

  await goToApp(page);
  const row = page.getByTestId("mobile-transport-band").getByTestId("ws-connection-status");
  await expect(row).toHaveCount(0, { timeout: 20_000 });

  const heights: Record<string, number> = {};
  const capture = async (phase: string, label = phase) => {
    await expect(row).toHaveAttribute("data-phase", phase, { timeout: 20_000 });
    await page.waitForTimeout(250); // let the cross-fade settle before the shot
    const box = (await noticeBar(page).boundingBox())!;
    heights[label] = box.height;
    // The pill and the bottom bar share the foot of the phone: they must stack, never overlap.
    const bar = await page.getByTestId("mobile-chrome-bar").boundingBox();
    if (bar) {
      const overlapX = Math.min(box.x + box.width, bar.x + bar.width) - Math.max(box.x, bar.x);
      const overlapY = Math.min(box.y + box.height, bar.y + bar.height) - Math.max(box.y, bar.y);
      expect(overlapX > 0.5 && overlapY > 0.5, `${label}: row ${JSON.stringify(box)} overlaps the bottom bar ${JSON.stringify(bar)}`).toBe(false);
    }
    await page.screenshot({ path: testInfo.outputPath(`phase-${label}.png`) });
  };

  // 1) The drop: every new dial is refused, as on a dead link. Of a link that
  // was there: cut before its first word, the row rightly says «connecting».
  await expect.poll(() => linked, { timeout: 20_000 }).toBe(true);
  blocked = true;
  live!.close();
  await capture("reconnecting");

  // The way out is one press away, in the notice's own box, and it is a whole target.
  await openNotices(page);
  const hit = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="ws-retry-now"]')!;
    const b = button.getBoundingClientRect();
    const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
    const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button") === button;
    return at(cx - 21, cy) && at(cx + 21, cy) && at(cx, cy - 21) && at(cx, cy + 21);
  });
  expect(hit, "the retry target reaches 44px").toBe(true);
  await page.keyboard.press("Escape");

  // 2) Past 10 s without a socket the server reads as unreachable.
  await capture("offline");

  // 3) It comes back: the resync is counted step by step.
  holdResync = true;
  blocked = false;
  await (await openNotices(page)).getByTestId("ws-retry-now").click();
  await capture("resync", "resync-step2");
  await expect(row).toContainText(/3\D+3/, { timeout: 10_000 });
  await capture("resync", "resync-step3");
  await expect(row).toHaveCount(0, { timeout: 20_000 });

  // 4) A deploy: the server names the restart before closing.
  holdResync = false;
  live!.send(JSON.stringify({ type: "server:restarting" }));
  blocked = true;
  live!.close();
  await capture("serverRestarting");
  blocked = false;
  await (await openNotices(page)).getByTestId("ws-retry-now").click();
  await expect(row).toHaveCount(0, { timeout: 20_000 });

  // 5) Socket up, data down: the reconnect's topics read is refused, the pill says cached data.
  const topicsRead = /\/api\/topics(\?|$)/;
  await page.route(topicsRead, (r) => r.fulfill({ status: 500, body: "{}" }));
  live!.close();
  await capture("cachedData");
  await page.unroute(topicsRead);
  await expect(row).toHaveCount(0, { timeout: 60_000 });

  const values = Object.values(heights);
  testInfo.annotations.push({ type: "heights", description: JSON.stringify(heights) });
  expect(Math.max(...values) - Math.min(...values), `heights per phase: ${JSON.stringify(heights)}`).toBeLessThanOrEqual(0.5);

  const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth);
  expect(overflow, "no horizontal scroll").toBeLessThanOrEqual(0);
});
