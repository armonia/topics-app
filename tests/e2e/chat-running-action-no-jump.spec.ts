/**
 * A RUNNING SHELL ACTION DOES NOT MAKE THE CHAT JUMP (card f3f2f6d7).
 *
 * Reported on 17/12 with this exact scene: a chat long enough to scroll, a turn
 * whose group reads "2/3 actions · 1 failed · Shell ×3" with the last Shell
 * still running and silent, the "working" row with elapsed time, tokens and
 * cost changing every second, and the agent's goal (5/7 steps) as the last
 * strip of the transcript. The view moved up and down.
 *
 * Real server turn from the fake CLI ("scene N"), at 784 px and 430 px, with
 * the reader in the middle of the chat and at the bottom. For 10 s every frame
 * records scrollTop, scrollHeight and the screen position of the row under the
 * reader; a ResizeObserver on the transcript, the dock, the goal bar and the
 * composer lists every element that changed size. The transcript must not
 * overflow sideways either: the working row wider than its column made the
 * horizontal overflow come and go every second.
 *
 * The numbers tick every 500 ms: 10 s hold the same twenty updates that 20 s
 * held at one a second, and still carry the timer past its first two-digit
 * value (the window starts after the turn did, so it ends past 10 s).
 *
 * At 375 px the working row must stay inside the screen: the tool text
 * truncates, the numbers stay visible.
 *
 * @covers CHAT-TOOL-13
 */
import { resolve } from "node:path";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { installFakeCli } from "./helpers/fake-claude-cli";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
// File level: `video` forces a new worker, so it cannot sit inside a describe.
test.use({ serviceWorkers: "block", viewport: { width: 784, height: 700 }, video: videoIfAllowed({ mode: "on", size: { width: 784, height: 700 } }) });

let removeCli: (() => void) | null = null;

type Sample = { calls: string | null; t: number; top: number; h: number; ch: number; sw: number; cw: number; bottom: number; anchor: number | null };

/** Records every frame for `ms`, anchored on the row at the middle of the viewport. */
function record(scroller: Locator, ms: number): Promise<{ samples: Sample[]; anchorIndex: string | null }> {
  return scroller.evaluate((el, duration) => new Promise<{ samples: Sample[]; anchorIndex: string | null }>((done) => {
    const out: Sample[] = [];
    const t0 = performance.now();
    let anchorIdx: string | null = null;
    const tick = () => {
      const box = el.getBoundingClientRect();
      if (anchorIdx === null) {
        for (const row of el.querySelectorAll<HTMLElement>("[data-index]")) {
          const r = row.getBoundingClientRect();
          if (r.top <= box.top + box.height / 2 && r.bottom >= box.top + box.height / 2) { anchorIdx = row.dataset.index ?? null; break; }
        }
      }
      const a = anchorIdx === null ? null : el.querySelector<HTMLElement>(`[data-index="${anchorIdx}"]`);
      out.push({ calls: document.querySelector('[data-testid="turn-multiplier"]')?.getAttribute("data-calls") ?? null, t: Math.round(performance.now() - t0), top: el.scrollTop, h: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth, bottom: el.scrollHeight - el.scrollTop - el.clientHeight, anchor: a ? a.getBoundingClientRect().top : null });
      if (performance.now() - t0 < duration) requestAnimationFrame(tick); else done({ samples: out, anchorIndex: anchorIdx });
    };
    requestAnimationFrame(tick);
  }), ms);
}

/** Watches the size of the chat, the dock, the goal bar and the composer and everything under them. */
function watchSizes(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __sizes: Record<string, { n: number; first: string; last: string }> };
    w.__sizes = {};
    const label = (el: Element) => {
      const id = el.closest("[data-testid]")?.getAttribute("data-testid") ?? "";
      return `${id} > ${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "").split(" ").slice(0, 3).join(".")}`;
    };
    const seen = new WeakMap<Element, string>();
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const now = `${Math.round(e.contentRect.width * 10) / 10}x${Math.round(e.contentRect.height * 10) / 10}`;
        const prev = seen.get(e.target);
        seen.set(e.target, now);
        if (prev === undefined || prev === now) continue;
        const r = (w.__sizes[label(e.target)] ??= { n: 0, first: prev, last: now });
        r.n++; r.last = now;
      }
    });
    const roots = [
      document.querySelector("[data-virtuoso-scroller]"),
      document.querySelector('[data-testid="live-turn-dock"]'),
      document.querySelector('[data-testid="chat-work-row"]'),
      document.querySelector("textarea")?.parentElement?.parentElement?.parentElement,
    ];
    for (const root of roots) if (root) { ro.observe(root); root.querySelectorAll("*").forEach((n) => ro.observe(n)); }
  });
}

const PARAGRAPH = "The rays should be long and full instead of small groups, and the vortex has to read as tilted when it loads. Each frame of the board is checked against the reference before the next one is cut, and the panel s=1 comes from the series render.";

/** A topic with a long history, the agent's goal at 5/7 and the scene turn running. */
async function openScene(page: Page, request: APIRequestContext, chatPage: { messageInput: Locator; sendMessage: (t: string) => Promise<void> }, name: string): Promise<{ id: string }> {
  const topic = await createTopic(request, name);
  await patchTopic(request, topic.id, { provider: "claude-code" });
  const { topics } = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
  const sessionKey = topics[topic.id]?.sessionKey;
  if (!sessionKey) throw new Error(`topic ${topic.id} has no sessionKey`);
  for (let i = 0; i < 8; i++) {
    await seedMessage(request, { sessionKey, role: "user", content: `Step ${i + 1}: check the frames again` });
    await seedMessage(request, { sessionKey, role: "assistant", content: `${PARAGRAPH}\n\n${PARAGRAPH}\n\n${PARAGRAPH}` });
  }
  const key = encodeURIComponent(sessionKey);
  const goal = await request.put(`${E2E_BASE}/api/sessions/${key}/goal`, { data: { content: "Vortex redone from scratch, first without clouds (tilted and good looking on load, under the hero)" } });
  expect(goal.ok(), "the agent's goal is set").toBe(true);
  const steps = Array.from({ length: 7 }, (_, i) => ({ content: i === 5 ? "Long and full rays instead of small groups (variant, by 01:45)" : `Step ${i + 1}`, status: i < 5 ? "completed" : i === 5 ? "in_progress" : "pending" }));
  const put = await request.put(`${E2E_BASE}/api/sessions/${key}/goal/steps`, { data: { steps } });
  expect(put.ok(), "the steps are set").toBe(true);
  await resetPaneStore(request, [topic.id]);
  await goToApp(page);
  await page.keyboard.press("Escape");
  await openTopic(page, new RegExp(name));
  await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  await expect(page.getByTestId("chat-work-plan")).toHaveText("5 di 7", { timeout: 15_000 });
  await chatPage.sendMessage("scene 60 every 500");
  await expect(page.getByTestId("tool-call-row-toolu_silent").getByTestId("shell-silent-status")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("turn-usage").first()).toBeVisible({ timeout: 15_000 });
  return topic;
}

test.describe("a running shell action", () => {
  test.describe.configure({ timeout: 150_000 });
  test.afterEach(() => { removeCli?.(); removeCli = null; });

  for (const width of [1024, 784, 430]) {
    for (const where of ["middle", "bottom"] as const) {
      test(`does not move the view at ${width}px with the reader at the ${where}`, async ({ page, request, chatPage }) => {
        removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-silent-tool.ts"));
        await page.setViewportSize({ width, height: 700 });
        const name = `no-jump-${width}-${where}-${Date.now()}`;
        const topic = await openScene(page, request, chatPage, name);
        try {
          const scroller = page.locator("[data-virtuoso-scroller]").first();
          if (where === "middle") {
            await scroller.hover();
            await page.mouse.wheel(0, -900);
            // Settled = the wheel has scrolled the view away from the bottom.
            await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 }).toBeGreaterThan(300);
            // The wheel has stopped: scrollTop is the same five frames apart.
            await expect.poll(() => scroller.evaluate((el) => new Promise<number>((done) => {
              const from = el.scrollTop;
              let n = 0;
              const step = () => (++n < 5 ? requestAnimationFrame(step) : done(Math.abs(el.scrollTop - from)));
              requestAnimationFrame(step);
            })), { timeout: 10_000 }).toBe(0);
          }
          await watchSizes(page);
          const { samples, anchorIndex } = await record(scroller, 10_000);
          const sizes = await page.evaluate(() => (window as unknown as { __sizes: unknown }).__sizes);
          const tops = samples.map((s) => s.top);
          const range = (k: keyof Sample) => { const v = samples.map((s) => Number(s[k])); return [Math.min(...v), Math.max(...v)]; };
          const overflowX = await scroller.evaluate((el) => getComputedStyle(el).overflowX);
          const report = { where, width, frames: samples.length, anchorIndex, overflowX, top: range("top"), scrollHeight: range("h"), clientHeight: range("ch"), scrollWidth: range("sw"), clientWidth: range("cw"), anchor: range("anchor"), sizes };
          await test.info().attach("probe.json", { body: JSON.stringify({ ...report, samples }, null, 1), contentType: "application/json" });
          console.log(`PROBE ${JSON.stringify(report)}`);
          expect(samples.length, "the probe ran").toBeGreaterThan(100);
          // The measure is worth something only while the numbers move: the calls tick once per update.
          expect(new Set(samples.map((s) => s.calls).filter(Boolean)).size, "the numbers under the running tool kept changing").toBeGreaterThanOrEqual(12);
          // The working row used to be wider than its column (705-794px), so the
          // transcript overflowed sideways and the overflow came and went as the
          // numbers changed width. With classic scrollbars (a Mac with a mouse)
          // that bar takes room and shortens the transcript at every swap;
          // headless WebKit draws overlay bars, so the overflow is what is held.
          expect(Math.max(...samples.map((s) => s.sw - s.cw)), "the transcript overflowed sideways").toBeLessThanOrEqual(0);
          if (where === "middle") {
            const anchors = samples.map((s) => s.anchor).filter((a): a is number => a !== null);
            // An empty list would make max - min = -Infinity and pass on nothing.
            expect(anchors.length, "the row under the reader was found in every frame").toBe(samples.length);
            expect(Math.max(...anchors) - Math.min(...anchors), "the row under the reader moved").toBeLessThanOrEqual(1);
            expect(Math.max(...tops) - Math.min(...tops), "scrollTop moved with the reader in the middle").toBeLessThanOrEqual(1);
          } else {
            expect(Math.max(...samples.map((s) => s.bottom)), "the view left the bottom").toBeLessThanOrEqual(4);
            let drops = 0;
            for (let i = 1; i < samples.length; i++) if (samples[i].top < samples[i - 1].top - 1) drops++;
            expect(drops, "the view went up and down").toBe(0);
          }
        } finally {
          await deleteTopic(request, topic.id);
        }
      });
    }
  }

  test("keeps the working row inside a 375px screen", async ({ page, request, chatPage }) => {
    removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-silent-tool.ts"));
    await page.setViewportSize({ width: 375, height: 700 });
    const name = `no-jump-375-${Date.now()}`;
    const topic = await openScene(page, request, chatPage, name);
    try {
      await page.screenshot({ path: test.info().outputPath("working-row-375.png") });
      const rows = page.locator('[data-turn-loader="true"]:visible');
      await expect(rows.first()).toBeVisible();
      const parts = await rows.evaluateAll((els) => els.map((el) => {
        const box = (sel: string) => { const n = el.querySelector(sel); if (!n) return null; const r = n.getBoundingClientRect(); return { left: r.left, right: r.right }; };
        const r = el.getBoundingClientRect();
        return { row: { left: r.left, right: r.right }, tool: box('[data-testid="turn-running-tool"]'), numbers: box('[data-testid="turn-loader-numbers"]') };
      }));
      console.log(`ROW375 ${JSON.stringify(parts)}`);
      expect(parts.some((p) => p.tool !== null), "a row shows the running tool").toBe(true);
      for (const p of parts) {
        expect(p.numbers, "the numbers are rendered").not.toBeNull();
        expect(p.row.right, "the working row ends inside the screen").toBeLessThanOrEqual(375);
        expect(p.numbers!.right, "the numbers end inside the screen").toBeLessThanOrEqual(375);
        expect(p.numbers!.left, "the numbers start inside the screen").toBeGreaterThanOrEqual(0);
        if (p.tool) expect(p.tool.right, "the tool text ends before the numbers").toBeLessThanOrEqual(p.numbers!.left);
      }
    } finally {
      await deleteTopic(request, topic.id);
    }
  });
});
