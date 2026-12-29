/**
 * A frozen page on a real Chromium: it stops, and after the thaw it animates and
 * can be photographed again. The service wiring is in server/browser-page-rest.test.ts.
 *
 * @covers BROWSER-REST-01
 */
import { expect, test } from "@playwright/test";
import { restUnwatchedPages } from "../../server/lib/browser-page-rest";

test("a resting page stops animating and resumes on the next action", async ({ page }) => {
  await page.setContent(`<script>window.frames_ = 0; (function tick() { window.frames_++; requestAnimationFrame(tick); })();</script>`);
  const frames = () => page.evaluate(() => (window as unknown as { frames_: number }).frames_);
  const contexts = new Map([["p", { lastActivity: 0, page, context: page.context() }]]);
  const names = [
    "getTargetId", "getOrCreate", "navigate", "goBack", "goForward", "reload", "click", "clickSelector",
    "fillSelector", "type", "keypress", "scroll", "hover", "screenshot", "accessibilitySnapshot", "evaluate",
    "fetchResource", "resize", "startScreencast", "dispatchInput", "describeFocusedField", "enableDomMode",
    "extractIndexedElements", "captureAnnotatedScreenshot", "resolveElementAtPoint", "describeElementAtPoint",
    "forgetSite", "siteDataRecords", "flushStorageState", "saveCookies", "loadCookies", "destroyContext",
  ];
  const service = Object.fromEntries(names.map((name) => [name, async () => {}])) as Record<string, (id: string) => Promise<unknown>>;
  service.close = async () => {};
  service.evaluate = async () => frames();
  restUnwatchedPages(service, contexts, (entry) => { entry.lastActivity = Date.now(); }, () => false, { afterMs: 3000, sweepMs: 100 });
  try {
    // A second page is the clock: thirty of its frames pass, none of the frozen one's.
    const clock = await page.context().newPage();
    const moved = async () => {
      const from = await frames();
      await clock.evaluate(() => new Promise<void>((done) => {
        let left = 30;
        requestAnimationFrame(function tick() { if (--left) requestAnimationFrame(tick); else done(); });
      }));
      return (await frames()) - from;
    };
    await expect.poll(moved).toBe(0);
    const resumed = (await service.evaluate("p")) as number;
    await expect.poll(frames, { intervals: [50] }).toBeGreaterThan(resumed);
    expect((await page.screenshot()).byteLength).toBeGreaterThan(0);
  } finally {
    await service.close("p");
  }
});
