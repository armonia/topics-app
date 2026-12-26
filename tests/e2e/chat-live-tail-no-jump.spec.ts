/**
 * A RUNNING SHELL WHOSE TAIL KEEPS SCROLLING DOES NOT MAKE THE CHAT JUMP (card 81afdcea).
 *
 * The scene of the report: a long chat, a turn with a group of Shells (two
 * closed, the last one running with its open body showing the live tail), the
 * working row under it. The tail is driven from the wire (`stream:tool_update`,
 * the whole current tail each time) every 500 ms for 15 s, with long lines, a
 * line redrawn with `\r` and a tail past the eight-line cut. Every frame
 * records scrollTop, scrollHeight and the screen position of the row under the
 * reader.
 *
 * @covers CHAT-TOOL-15
 */
import type { Locator } from "@playwright/test";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ serviceWorkers: "block", viewport: { width: 784, height: 700 }, video: videoIfAllowed({ mode: "on", size: { width: 784, height: 700 } }) });

type Sample = { top: number; h: number; bottom: number; anchor: number | null };

/** Records every frame for `ms`, anchored on the row at the middle of the viewport. */
function record(scroller: Locator, ms: number): Promise<Sample[]> {
  return scroller.evaluate((el, duration) => new Promise<Sample[]>((done) => {
    const out: Sample[] = [];
    const t0 = performance.now();
    let idx: string | null = null;
    const tick = () => {
      const box = el.getBoundingClientRect();
      if (idx === null) {
        for (const row of el.querySelectorAll<HTMLElement>("[data-index]")) {
          const r = row.getBoundingClientRect();
          if (r.top <= box.top + box.height / 2 && r.bottom >= box.top + box.height / 2) { idx = row.dataset.index ?? null; break; }
        }
      }
      const a = idx === null ? null : el.querySelector<HTMLElement>(`[data-index="${idx}"]`);
      out.push({ top: el.scrollTop, h: el.scrollHeight, bottom: el.scrollHeight - el.scrollTop - el.clientHeight, anchor: a ? a.getBoundingClientRect().top : null });
      if (performance.now() - t0 < duration) requestAnimationFrame(tick); else done(out);
    };
    requestAnimationFrame(tick);
  }), ms);
}

const PARAGRAPH = "The rays should be long and full instead of small groups, and the vortex has to read as tilted when it loads. Each frame of the board is checked against the reference before the next one is cut.";

/** The tail a long `ssh` search would have printed after `n` updates. */
function tailAt(n: number): string {
  const lines = Array.from({ length: 6 + n }, (_, i) => (i % 5 === 3
    ? `${i}: ${"db_url sqlite:///state/trades.sqlite ".repeat(6)}`
    : i % 7 === 4 ? `progress ${i}%\rprogress ${i + 1}%` : `regime-TrendBreakout-${i}.log`));
  return lines.join("\n") + (n % 2 ? "\n" : "");
}

test.describe("a running shell with a scrolling tail", () => {
  test.describe.configure({ timeout: 120_000 });

  for (const width of [1408, 784, 430]) {
    for (const where of ["middle", "bottom"] as const) {
      test(`does not move the view at ${width}px with the reader at the ${where}`, async ({ page, request, chatPage }) => {
        await page.setViewportSize({ width, height: 600 });
        const name = `live-tail-jump-${width}-${where}-${Date.now()}`;
        const topic = await createTopic(request, name);
        try {
          const { topics } = (await (await request.get(`/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
          const sessionKey = topics[topic.id]?.sessionKey;
          if (!sessionKey) throw new Error("the topic has no sessionKey");
          for (let i = 0; i < 8; i++) {
            await seedMessage(request, { sessionKey, role: "user", content: `Step ${i + 1}: check the frames again` });
            await seedMessage(request, { sessionKey, role: "assistant", content: `${PARAGRAPH}\n\n${PARAGRAPH}\n\n${PARAGRAPH}` });
          }
          await resetPaneStore(request, [topic.id]);
          const ws = await interceptWebSocket(page);
          await goToApp(page);
          await page.keyboard.press("Escape");
          const history = page.waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 }).catch(() => null);
          await openTopic(page, new RegExp(name));
          await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
          await history;
          await expect.poll(() => ws.getByType("subscribe").some(({ direction, data }) => direction === "client" && JSON.parse(data).topicIds?.includes(topic.id))).toBe(true);

          const topicId = topic.id;
          ws.send({ type: "stream:start", sessionKey, topicId, messageId: `m-${Date.now()}` });
          for (const id of ["toolu_a", "toolu_b"]) {
            const cmd = `ls ${id}`;
            const failed = id === "toolu_b";
            ws.send({ type: "stream:tool_call", sessionKey, topicId, toolCall: { id, name: "Bash", args: { command: cmd }, status: "running", detail: { type: "shell", command: cmd } } });
            ws.send({ type: "stream:tool_result", sessionKey, topicId, toolCallId: id, status: failed ? "error" : "success", result: "ok", detail: { type: "shell", command: cmd, output: "ok", exitCode: failed ? 1 : 0 } });
          }
          const command = "timeout 60 ssh some-node 'cd /opt/lab; ls state; grep -n -i \"db_url\\|sqlite\" state/*.py | head -5; find / -xdev -name \"*.sqlite\" 2>/dev/null | head'";
          ws.send({ type: "stream:tool_call", sessionKey, topicId, toolCall: { id: "toolu_live", name: "Bash", args: { command }, status: "running", detail: { type: "shell", command } } });
          ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId: "toolu_live", partialResult: tailAt(0) });
          const tail = page.getByTestId("tool-call-row-toolu_live").getByTestId("shell-running-tail");
          await expect(tail).toBeVisible({ timeout: 10_000 });
          // Past the eight-line cut: the steady state of a long command.
          ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId: "toolu_live", partialResult: tailAt(4) });
          await expect(tail).toContainText("Sopra c'è altro output");

          // The report's footer also held a turn written while the agent worked: it sits UNDER the working row.
          // Delivered the way another window would (the queue's own `storage` channel), the turn itself being synthetic.
          await page.evaluate((key) => {
            const newValue = JSON.stringify([{ id: "queued-1", content: "the idea is to do as much as possible in the safest way", queuedAt: new Date().toISOString() }]);
            window.dispatchEvent(new StorageEvent("storage", { key: `msgQueue:v2:${key}`, newValue }));
          }, sessionKey);
          await expect(page.getByTestId("queued-bubble")).toBeVisible({ timeout: 10_000 });

          const scroller = page.locator("[data-virtuoso-scroller]").first();
          if (where === "middle") {
            await scroller.hover();
            await page.mouse.wheel(0, -900);
            await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 }).toBeGreaterThan(300);
          } else {
            // The queued bubble grows the footer: let the follow settle at the bottom before measuring, or the probe records the setup, not a jump.
            await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 }).toBeLessThanOrEqual(4);
          }
          let n = 5;
          const feed = setInterval(() => {
            ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId: "toolu_live", partialResult: tailAt(n++) });
          }, 500);
          let samples: Sample[];
          try { samples = await record(scroller, 15_000); } finally { clearInterval(feed); }
          await test.info().attach("probe.json", { body: JSON.stringify(samples), contentType: "application/json" });
          expect(samples.length, "the probe ran").toBeGreaterThan(200);
          if (where === "middle") {
            const anchors = samples.map((s) => s.anchor).filter((a): a is number => a !== null);
            expect(anchors.length, "the row under the reader was found in every frame").toBe(samples.length);
            expect(Math.max(...anchors) - Math.min(...anchors), "the row under the reader moved").toBeLessThanOrEqual(1);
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
});
