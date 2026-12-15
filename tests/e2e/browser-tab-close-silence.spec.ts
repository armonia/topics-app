import { test, expect } from "./fixtures/browser-v2.fixture";
import { goToApp, openTopic } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * CLOSING ONE TAB OF THE TOPIC'S BROWSER WINDOW SILENCES ITS PAGE.
 *
 * Real media, no stub of the player: the first tab holds a document with an
 * <audio> element playing a generated WAV (a tone, looped), in the pane's real
 * <iframe>. Playback is started by a real click on a button inside the frame, so no
 * autoplay browser flag is needed. Each tab has its own address (the second
 * one is a page without audio). A SECOND tab is open
 * too: closing the last tab would hide the whole window, which is the other
 * requirement (a closed window), so here only the playing tab goes and the
 * window and the other tab must stay. The assertion is on the media elements:
 * playing before the tab's X, none playing after it.
 *
 * The native shell (a hidden view keeps sounding) is covered by the unit test
 * `useTauriBrowser.silence.test.ts`, which closes the view of an unmounted tab.
 *
 * @covers CHAT-BROWSER-05
 */
const PAGE_URL = "https://audio-tab.test/";
const OTHER_URL = "https://audio-tab.test/other";
const ctxOther = "tabsilence-other";
const AUDIO_PAGE =
  '<!doctype html><audio id="a" src="tone.wav" loop></audio><button id="go" style="width:200px;height:80px" onclick="document.getElementById(\'a\').play()">play</button>';

/** One second of 8 kHz mono 8-bit silence-with-a-click WAV; looped, so it never ends by itself. */
function wavBase64(): string {
  const samples = 8000;
  const bytes = Buffer.alloc(44 + samples);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + samples, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(8000, 28); bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples, 40);
  for (let i = 0; i < samples; i++) bytes[44 + i] = 128 + Math.round(60 * Math.sin((i / 8000) * 2 * Math.PI * 440));
  return bytes.toString("base64");
}

test.describe("closing a browser tab silences its page", () => {
  let topicId = "";
  let topicName = "";
  const ctx = `tabsilence-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    topicName = `tab-silence-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
  });
  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request).catch(() => {});
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test("a playing tab, closed with its X, leaves no media playing", async ({ page, browserProcessPageV2, request }) => {
    await resetPaneStore(request, [topicId]);
    const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topicId}`, {
      ignoreHTTPSErrors: true,
      data: {
        mode: "exp", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
        tabs: [
          { contextId: ctx, url: PAGE_URL, title: "Audio", openedBy: "agent" },
          { contextId: ctxOther, url: OTHER_URL, title: "Other", openedBy: "agent" },
        ],
        activeContextId: ctx, promoted: [],
      },
    });
    expect(res.ok()).toBeTruthy();

    await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 15 });
    await browserProcessPageV2.mockBrowserContexts([]);
    await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: PAGE_URL, title: "Audio", hasScreenshot: true });
    // Registered after the broader /api/browsers/* mocks so it wins. Each context
    // reports its own address, so only the first tab loads the audio page.
    await page.route(/\/api\/browsers\/[^/]+$/, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const id = new URL(route.request().url()).pathname.split("/").pop();
      if (id === "framable") return route.fallback();
      const isOther = id === ctxOther;
      return route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ url: isOther ? OTHER_URL : PAGE_URL, title: isOther ? "Other" : "Audio", connected: true }),
      });
    });
    await page.route(/\/api\/browsers\/framable/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ framable: true }) }));
    await page.route(`${PAGE_URL}**`, (route) => {
      if (route.request().url().endsWith("tone.wav")) {
        return route.fulfill({ status: 200, contentType: "audio/wav", body: Buffer.from(wavBase64(), "base64") });
      }
      return route.fulfill({
        status: 200, contentType: "text/html",
        body: route.request().url() === OTHER_URL ? "<!doctype html><p>no audio here</p>" : AUDIO_PAGE,
      });
    });

    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const frameOf = (id: string) => page.locator(`[data-browser-frame-for="${id}"] iframe`);
    await expect(frameOf(ctx)).toBeAttached({ timeout: 15_000 });
    const playing = () =>
      Promise.all(page.frames().filter((f) => f !== page.mainFrame()).map((f) =>
        f.evaluate(() => Array.from(document.querySelectorAll("audio,video")).filter((m) => !(m as HTMLMediaElement).paused).length).catch(() => 0),
      )).then((n) => n.reduce((a, b) => a + b, 0));

    // Real playback: a trusted key press on the button inside the first tab's
    // page. A mouse click is hit-tested and the pane's frame slot sits over the
    // iframe, so the keyboard (a real user gesture too) goes to the focused frame.
    await page.frameLocator(`[data-browser-frame-for="${ctx}"] iframe`).locator("#go").focus({ timeout: 15_000 });
    await page.keyboard.press("Enter");
    await expect.poll(playing, { timeout: 15_000 }).toBe(1);

    const tab = (id: string) => page.locator(`[data-testid="topic-browser-tab"][data-context-id="${id}"]`);
    await tab(ctx).locator('[data-testid="topic-browser-tab-close"]').click();
    await expect(tab(ctx)).toHaveCount(0);

    // Only that tab went: the window and the other tab are still there.
    await expect(tab(ctxOther)).toHaveCount(1);
    await expect(page.locator('[data-testid="topic-browser-window"]')).toBeVisible();
    // Nothing that could still sound: the frame is gone and no media plays anywhere.
    await expect.poll(playing, { timeout: 5_000 }).toBe(0);
  });
});
