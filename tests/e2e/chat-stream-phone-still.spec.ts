import { test, expect, type Page, type Locator } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);

/**
 * A STREAMING ANSWER ON THE PHONE DOES NOT MOVE WHAT THE READER IS LOOKING AT.
 *
 * Reported on the iPhone 16 Pro PWA (09/12): while an agent answers, the chat
 * jumps. Measured at 402x874 in Chromium, frame by frame, sampled AFTER each
 * paint (a rAF sample reads the layout before the frame's own pin and reports
 * gaps nobody sees):
 *
 * - parked at the bottom, the bottom stayed glued on every painted frame;
 * - a finger dragging the transcript down mid-stream is where it broke: the
 *   rows under the finger slid by the streamed growth, and the view was pulled
 *   back down when the finger lifted.
 *
 * Both are measured here: the row the reader is looking at may move only by
 * what the finger moved, and once the finger lifts nothing moves at all.
 * Chromium only (the finger is driven through CDP); the parked case was also
 * measured green in WebKit at the same size.
 *
 * @covers CHAT-01
 */

interface Frame { t: number; top: number; h: number; d: number; ref: number | null }

/** Records every painted frame of the scroller from now on (post-paint: a task queued from rAF). */
async function record(scroller: Locator): Promise<void> {
  await scroller.evaluate((el) => {
    const w = window as unknown as { __frames: Frame[]; __cls: number; __stop: boolean; __ref: Element | null };
    w.__frames = []; w.__cls = 0; w.__stop = false; w.__ref = null;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) w.__cls += e.value;
    }).observe({ type: "layout-shift" });
    const mc = new MessageChannel();
    mc.port1.onmessage = () => {
      const ref = w.__ref?.isConnected ? Math.round(w.__ref.getBoundingClientRect().top) : null;
      w.__frames.push({ t: performance.now(), top: el.scrollTop, h: el.scrollHeight, d: el.scrollHeight - el.scrollTop - el.clientHeight, ref });
      if (!w.__stop) requestAnimationFrame(() => mc.port2.postMessage(0));
    };
    requestAnimationFrame(() => mc.port2.postMessage(0));
  });
}

async function frames(page: Page): Promise<Frame[]> {
  return page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames.slice());
}

const PARAGRAPH = "The answer grows a few words at a time, the way a model writes it on a narrow phone screen. ";

test.describe.serial("a streaming answer on the phone", () => {
  // The iPhone 16 Pro of the report, user agent included: react-virtuoso
  // takes a branch of its own on an iPhone (the correction parked in a list
  // offset until the scroll ends), and that branch is what the reader saw.
  test.use({
    viewport: { width: 402, height: 874 },
    hasTouch: true,
    isMobile: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  });
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeAll(async ({ request }) => {
    topicName = `phone-stream-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    for (let i = 0; i < 30; i++) {
      await request.post(`${E2E_BASE}/api/topics/${topicId}/system-message`, {
        data: { content: `#${i + 1} ${PARAGRAPH.repeat(1 + (i % 4))}` },
        ignoreHTTPSErrors: true,
      });
    }
    const topics = (await (await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true })).json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics.topics).find((t) => t.id === topicId)?.sessionKey ?? "";
    expect(sessionKey).toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  async function open(page: Page) {
    const wire = await interceptWebSocket(page);
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    const scroller = page.locator('[data-testid="virtuoso-scroller"], [data-virtuoso-scroller]').first();
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight > 400 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1), { timeout: 15_000 })
      .toBe(true);
    const id = `phone-live-${Date.now()}`;
    const chunk = (content: string) => wire.send({ type: "stream:content_chunk", sessionKey, topicId, messageId: id, content });
    const bubble = page.locator(`[data-testid="chat-message"][data-message-id="${id}"]`);
    // The turn starts once the page has subscribed to the topic; the frame is
    // repeated until it lands, instead of reading the subscription off the
    // wire (WebKit's socket does not show it to the route).
    await expect(async () => {
      wire.send({ type: "stream:start", sessionKey, topicId, messageId: id });
      chunk("Here is the plan. ");
      await expect(bubble).toHaveCount(1, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    return { scroller, id, chunk, end: () => wire.send({ type: "stream:end", sessionKey, topicId, messageId: id }) };
  }

  /** Streams `n` chunks, one every ~40 ms, with a fenced block and a list on the way. */
  async function stream(page: Page, chunk: (c: string) => void, n: number, sentence = false) {
    const words = PARAGRAPH.split(" ");
    for (let i = 0; i < n; i++) {
      chunk(sentence ? PARAGRAPH : `${words[i % words.length]} `);
      if (i === 12) chunk("\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n- one\n- two\n\n");
      await page.evaluate(() => new Promise((r) => setTimeout(r, 40)));
    }
  }

  test("parked at the bottom, the bottom stays glued on every painted frame", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-01" });
    const { scroller, chunk, end } = await open(page);
    await record(scroller);
    await stream(page, chunk, 60);
    end();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 800)));
    const fr = await frames(page);
    const off = fr.filter((f) => f.d > 1);
    console.log(`[phone-stream] parked: ${fr.length} frames, ${off.length} off the bottom`, JSON.stringify(off.slice(0, 8).map((f) => Math.round(f.d))));
    expect(off, "a painted frame left the bottom while the answer streamed").toEqual([]);
  });

  test("a finger that drags the transcript down mid-stream owns it: nothing slides under it, nothing moves once it lifts", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-01" });
    const { scroller, chunk, end } = await open(page);
    await stream(page, chunk, 10);
    await record(scroller);
    // The row under the middle of the screen is the one being read.
    await scroller.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const y = r.top + r.height / 2;
      const rows = [...el.querySelectorAll('[data-testid="chat-message"]')];
      (window as unknown as { __ref: Element | null }).__ref = rows.find((row) => { const b = row.getBoundingClientRect(); return b.top <= y && b.bottom >= y; }) ?? null;
    });
    const box = (await scroller.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const gestureStart = await page.evaluate(() => performance.now());
    // A real finger: touch events, the way iOS delivers them, 20 steps of
    // 13 px, while the answer keeps streaming in under it.
    const x = Math.round(box.x + box.width / 2);
    const y0 = Math.round(box.y + box.height / 2 - 100);
    // The gesture ends when the scroll it started ends, inertia included:
    // a finger lifting at speed flings the list on, as on an iPhone, and that
    // glide is the reader's own motion (on a slow CI runner it outlasts the
    // lift by a few frames). `scrollend` is also the moment Virtuoso's iOS
    // branch commits its parked correction, so the pull back is still caught.
    await scroller.evaluate((el) => {
      const w = window as unknown as { __settled: Promise<number> | null };
      w.__settled = null;
      el.addEventListener("touchend", () => {
        w.__settled = new Promise((r) => {
          let timer = setTimeout(() => r(performance.now()), 300);
          el.addEventListener("scrollend", () => { clearTimeout(timer); timer = setTimeout(() => r(performance.now()), 0); }, { once: true });
        });
      }, { once: true });
    });
    const drag = (async () => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
      for (let i = 1; i <= 20; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y0 + i * 13 }] });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    })();
    // A sentence per chunk, so the answer grows by lines WHILE the finger is
    // down: a word per chunk wraps a new line every ~0.5 s, and on a CI runner
    // the drag then saw one growth or none, green with or without the fix.
    const streaming = stream(page, chunk, 50, true);
    await drag;
    const lifted = await page.evaluate(() => (window as unknown as { __settled: Promise<number> }).__settled);
    await streaming;
    end();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 800)));
    const fr = (await frames(page)).filter((f) => f.t >= gestureStart && f.ref != null);
    // The reader's row moves with the finger and with nothing else: its offset
    // in the content (`ref + top`) is constant.
    const anchor = fr[0]!.ref! + fr[0]!.top;
    const slid = fr.filter((f) => Math.abs(f.ref! + f.top - anchor) > 1);
    // Once the finger is up, the view stays put.
    // From the last frame painted before the gesture settled: no grace window
    // in which a correction committed at scrollend could hide.
    const after = fr.slice(Math.max(0, fr.findIndex((f) => f.t > lifted) - 1));
    const pulled = after.filter((f, i) => i > 0 && Math.abs(f.top - after[i - 1]!.top) > 1);
    console.log(`[phone-stream] drag: ${fr.length} frames, slid ${slid.length} (max ${Math.max(0, ...slid.map((f) => Math.round(Math.abs(f.ref! + f.top - anchor))))}px), moved after lift ${pulled.length}`, JSON.stringify(pulled.slice(0, 6).map((f) => Math.round(f.top))));
    console.log(`[phone-stream] drag trace (t, top, d, ref):`, JSON.stringify(fr.filter((_, i) => i % 3 === 0).map((f) => [Math.round(f.t - gestureStart), Math.round(f.top), Math.round(f.d), f.ref])));
    expect(after.length, "the stream ended before the finger lifted: nothing measured after it").toBeGreaterThan(10);
    expect(fr[fr.length - 1]!.d, "the drag did not take the view off the bottom").toBeGreaterThan(100);
    expect(slid, "the row under the finger slid with the streamed growth").toEqual([]);
    expect(pulled, "the view moved after the finger lifted").toEqual([]);
  });
});
