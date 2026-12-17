/**
 * A RUNNING SHELL ACTION DOES NOT MAKE THE CHAT JUMP (card f3f2f6d7).
 *
 * Reported on 17/12: with a Bash running, the "working" row and the silent
 * shell status tick every second (elapsed, tokens, cost) and the view moved up
 * and down. The row's phrase was allowed to wrap, so when the numbers beside it
 * changed width the row flipped between one and two lines.
 *
 * Real server turn from the fake CLI ("silent N" = a Bash `sleep N`), in a
 * narrow window so the row is tight. For 10 s every frame records scrollTop and
 * the screen position of a message row above the live one.
 *
 * @covers CHAT-TOOL-13
 */
import { resolve } from "node:path";
import { expect, type Locator } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { installFakeCli } from "./helpers/fake-claude-cli";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";

hermetic(test);
// File level: `video` forces a new worker, so it cannot sit inside a describe.
test.use({ serviceWorkers: "block", viewport: { width: 430, height: 700 }, video: { mode: "on", size: { width: 430, height: 700 } } });

let removeCli: (() => void) | null = null;

type Sample = { top: number; h: number; bottom: number; anchor: number | null };

/** Records every frame for `ms`, anchored on the row at the middle of the viewport. */
function record(scroller: Locator, ms: number): Promise<Sample[]> {
  return scroller.evaluate((el, duration) => new Promise<Sample[]>((done) => {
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
      out.push({ top: el.scrollTop, h: el.scrollHeight, bottom: el.scrollHeight - el.scrollTop - el.clientHeight, anchor: a ? a.getBoundingClientRect().top : null });
      if (performance.now() - t0 < duration) requestAnimationFrame(tick); else done(out);
    };
    requestAnimationFrame(tick);
  }), ms);
}

test.describe("a running shell action", () => {
  test.describe.configure({ timeout: 150_000 });
  test.afterEach(() => { removeCli?.(); removeCli = null; });

  for (const where of ["middle", "bottom"] as const) {
    test(`does not move the view with the reader at the ${where}`, async ({ page, request, chatPage }) => {
      removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-silent-tool.ts"));
      const topic = await createTopic(request, `no-jump-${where}-${Date.now()}`);
      await patchTopic(request, topic.id, { provider: "claude-code" });
      await resetPaneStore(request, [topic.id]);
      try {
        await goToApp(page);
        await page.keyboard.press("Escape");
        await openTopic(page, new RegExp(topic.name));
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
        for (let i = 0; i < 6; i++) {
          await chatPage.sendMessage("silent 1");
          await expect(page.getByTestId("tool-call-row-toolu_silent")).toHaveCount(i + 1, { timeout: 30_000 });
          await expect(page.getByTestId("chat-streaming-indicator")).toHaveCount(0, { timeout: 30_000 });
        }
        await chatPage.sendMessage("silent 25");
        const row = page.getByTestId("tool-call-row-toolu_silent").last();
        await expect(row.getByTestId("shell-silent-status")).toBeVisible({ timeout: 30_000 });
        const scroller = page.locator('[data-testid="virtuoso-scroller"], [data-virtuoso-scroller]').first();
        if (where === "middle") {
          await scroller.hover();
          await page.mouse.wheel(0, -600);
          // Settled = the wheel has scrolled the view away from the bottom.
          await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 }).toBeGreaterThan(100);
        }
        const samples = await record(scroller, 10_000);
        if (where === "middle") {
          const anchors = samples.map((s) => s.anchor).filter((a): a is number => a !== null);
          expect(Math.max(...anchors) - Math.min(...anchors), "the row under the reader moved").toBeLessThanOrEqual(1);
          expect(Math.max(...samples.map((s) => s.top)) - Math.min(...samples.map((s) => s.top))).toBeLessThanOrEqual(1);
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
});
