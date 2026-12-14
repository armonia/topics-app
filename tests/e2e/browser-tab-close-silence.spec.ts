import { test, expect } from "./fixtures/browser-v2.fixture";
import { goToApp, openTopic } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * CLOSING ONE TAB OF THE TOPIC'S BROWSER WINDOW SILENCES ITS PAGE.
 *
 * Real media, no stub of the player: the page in the tab is a document with an
 * <audio> element playing a generated WAV (a tone, looped), loaded in the
 * pane's real <iframe>. The assertion is on the media element itself: playing
 * before the tab's X, and no frame alive that holds a playing media element
 * after it. A tab that is merely put away is not covered here (CHAT-BROWSER-04
 * says it may keep sounding).
 *
 * @covers CHAT-BROWSER-04
 */
const PAGE_URL = "https://audio-tab.test/";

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
        mode: "expanded", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
        tabs: [{ contextId: ctx, url: PAGE_URL, title: "Audio", openedBy: "agent" }],
        activeContextId: ctx, promoted: [],
      },
    });
    expect(res.ok()).toBeTruthy();

    await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 15 });
    await browserProcessPageV2.mockBrowserContexts([]);
    await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: PAGE_URL, title: "Audio", hasScreenshot: true });
    // Registered after the broader /api/browsers/* mocks so it wins.
    await page.route(/\/api\/browsers\/framable/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ framable: true }) }));
    await page.route(`${PAGE_URL}**`, (route) => {
      if (route.request().url().endsWith("tone.wav")) {
        return route.fulfill({ status: 200, contentType: "audio/wav", body: Buffer.from(wavBase64(), "base64") });
      }
      return route.fulfill({
        status: 200, contentType: "text/html",
        body: '<!doctype html><audio id="a" src="tone.wav" loop autoplay></audio>',
      });
    });

    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const iframe = page.locator('[data-testid="browser-iframe"]');
    // Attached is enough: media plays whether or not the frame has a layout box.
    await expect(iframe).toBeAttached({ timeout: 15_000 });
    const playing = () =>
      Promise.all(page.frames().filter((f) => f !== page.mainFrame()).map((f) =>
        f.evaluate(() => Array.from(document.querySelectorAll("audio,video")).filter((m) => !(m as HTMLMediaElement).paused).length).catch(() => 0),
      )).then((n) => n.reduce((a, b) => a + b, 0));

    // Real playback: the page started the tone (autoplay is allowed by the e2e browser flags).
    await expect.poll(playing, { timeout: 15_000 }).toBeGreaterThan(0);

    await page.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctx}"] [data-testid="topic-browser-tab-close"]`).click();
    await expect(page.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctx}"]`)).toHaveCount(0);

    // Nothing that could still sound: the frame is gone and no media plays anywhere.
    await expect(iframe).toHaveCount(0);
    expect(await playing()).toBe(0);
  });
});
