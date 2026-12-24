/**
 * ink-scale.spec.ts: click to ink on a workspace that looks like a real one.
 *
 * `ink-latency.spec.ts` measures on a near-empty server, so it stays green while
 * a full workspace waits. This spec seeds ~1000 topics and measures:
 *
 *   topic-open    switch to a topic that is already open in a tab
 *   topic-fresh   switch to a topic whose chat was never opened in this session
 *   cmdk-open     press the palette shortcut -> the palette dialog is painted
 *   cmdk-filter   type a query -> the first filtered result is painted
 *
 * It does not judge: it writes its part of `test-results/ink-latency.json` and
 * `scripts/check-ink-latency.ts` compares it with `ink-budget.json`.
 *
 * @covers PERF-02
 */
import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { measureInk, median, type InkSample } from "./helpers/ink";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const SAMPLES = 5;
const BULK_TOPICS = Number(process.env.INK_SEED_TOPICS ?? 1000);
const OUT_PATH = resolve(__dirname, "../../test-results/ink-latency.json");
const stamp = Date.now();

const sessionKeyOf = (id: string) => `topic:${id.slice(0, 8)}`;
const round1 = (n: number) => Math.round(n * 10) / 10;

test.describe("INK: click to ink on a seeded workspace", () => {
  test.describe.configure({ timeout: 600_000 });

  test("measures topic switch and the command palette on ~1000 topics", async ({ page, request }, testInfo) => {
    const created: string[] = [];
    try {
      // Long chats for the topics that get measured; bare rows for the rest.
      const open = [await createTopic(request, `Ink-Open-A-${stamp}`), await createTopic(request, `Ink-Open-B-${stamp}`)];
      const fresh: { id: string; name: string }[] = [];
      for (let i = 0; i < SAMPLES; i++) fresh.push(await createTopic(request, `Ink-Fresh-${i}-${stamp}`));
      created.push(...open.map((t) => t.id), ...fresh.map((t) => t.id));
      for (const t of [...open, ...fresh]) {
        for (let m = 0; m < 60; m++) {
          await seedMessage(request, {
            sessionKey: sessionKeyOf(t.id),
            role: m % 2 ? "assistant" : "user",
            content: m === 59 ? `ink-last-${t.id}` : `Message ${m} of ${t.name}: ${"lorem ipsum dolor sit amet ".repeat(12)}`,
          });
        }
      }
      for (let i = 0; i < BULK_TOPICS; i++) {
        const res = await request.post(`${E2E_BASE}/api/topics`, { data: { name: `Bulk topic ${i} ${stamp}` } });
        expect(res.ok(), "the topics API refused a seed topic").toBe(true);
        created.push(((await res.json()) as { id: string }).id);
      }

      await resetPaneStore(request, [...open, ...fresh].map((t) => t.id));
      for (const t of fresh) await seedTopicIntoSidebar(request, t.id);
      await page.goto("/");
      await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 30_000 });

      const panelOf = (name: string) => `[data-testid="chat-panel"][aria-label="${name} panel"]`;
      const lastOf = (t: { id: string; name: string }) => ({
        selector: `${panelOf(t.name)} [data-message-id], ${panelOf(t.name)} [data-preview-tail]`,
        text: `ink-last-${t.id}`,
      });
      const tab = (id: string) => page.locator(`[data-pane-id="${id}"]`).first();

      // topic-open: both topics opened untimed first, then alternate.
      for (const t of [open[0]!, open[1]!, open[0]!]) {
        await tab(t.id).click();
        await expect(page.locator(lastOf(t).selector).first()).toBeVisible({ timeout: 30_000 });
      }
      const openSamples: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        const to = open[i % 2 === 0 ? 1 : 0]!;
        openSamples.push(await measureInk(page, { gesture: "pointerdown", target: lastOf(to), act: () => tab(to.id).click() }));
      }

      // topic-fresh: each sample is a topic nobody opened yet.
      const freshSamples: InkSample[] = [];
      for (const t of fresh) {
        freshSamples.push(await measureInk(page, { gesture: "pointerdown", target: lastOf(t), act: () => tab(t.id).click() }));
      }

      // cmdk-open and cmdk-filter.
      const palette = page.getByTestId("command-palette");
      const paletteOpen: InkSample[] = [];
      const paletteFilter: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        paletteOpen.push(
          await measureInk(page, {
            gesture: "keydown",
            target: { selector: '[data-testid="command-palette"]' },
            act: () => page.keyboard.press("Meta+k"),
          }),
        );
        await expect(palette).toBeVisible();
        // A blurred veil is filtered again on every keystroke of the card above it.
        await expect(page.getByTestId("command-palette-veil")).toHaveCSS("backdrop-filter", "none");
        // The query is typed UNTIMED with a trailing "#" that matches nothing, and the
        // measured gesture is the single Backspace that makes the row appear. Timing
        // the whole typing measured Playwright's per-key round trips (about 30 keys),
        // not the palette: the filter cost of ONE keystroke is what a person feels.
        const query = `Bulk topic ${600 + i} ${stamp}`;
        await page.keyboard.type(`${query}#`);
        await expect(palette.locator('[data-kind="chat"]')).toHaveCount(0);
        paletteFilter.push(
          await measureInk(page, {
            gesture: "keydown",
            target: { selector: '[data-testid="command-palette"] [data-kind="chat"]', text: query },
            act: () => page.keyboard.press("Backspace"),
          }),
        );
        await page.keyboard.press("Escape");
        await expect(palette).toHaveCount(0, { timeout: 10_000 });
      }

      // A short query matches the whole seed: the palette must stop at its row cap and
      // show it. Not timed; the picture is the proof that the cap reads well.
      await page.keyboard.press("Meta+k");
      await expect(palette).toBeVisible();
      await page.keyboard.type("Bulk topic");
      await expect(palette.getByRole("option").first()).toBeVisible();
      expect(await palette.getByRole("option").count()).toBeLessThanOrEqual(150);
      await page.screenshot({ path: testInfo.outputPath("palette-over-50-results.png") });
      await testInfo.attach("palette-over-50-results", { path: testInfo.outputPath("palette-over-50-results.png"), contentType: "image/png" });
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0, { timeout: 10_000 });

      const gestures: Record<string, unknown> = {};
      for (const [key, samples] of Object.entries({
        "topic-open": openSamples,
        "topic-fresh": freshSamples,
        "cmdk-open": paletteOpen,
        "cmdk-filter": paletteFilter,
      })) {
        const ms = samples.map((s) => s.ms);
        gestures[key] = {
          samples: ms.map(round1),
          frames: samples.map((s) => s.frames),
          medianMs: round1(median(ms)),
          minMs: round1(Math.min(...ms)),
          maxMs: round1(Math.max(...ms)),
        };
        expect(Math.min(...ms), `${key}: a sample measured <= 0ms, the probe is lying`).toBeGreaterThan(0);
      }
      testInfo.annotations.push({ type: "ink-scale", description: JSON.stringify(gestures) });

      let current: { gestures?: Record<string, unknown> } = {};
      try {
        current = JSON.parse(readFileSync(OUT_PATH, "utf8"));
      } catch {
        // Nothing to merge into.
      }
      mkdirSync(resolve(__dirname, "../../test-results"), { recursive: true });
      writeFileSync(
        OUT_PATH,
        `${JSON.stringify({ ...current, gestures: { ...(current.gestures ?? {}), ...gestures }, seededTopics: BULK_TOPICS }, null, 2)}\n`,
      );
    } finally {
      for (const id of created) await deleteTopic(request, id).catch(() => {});
    }
  });
});
