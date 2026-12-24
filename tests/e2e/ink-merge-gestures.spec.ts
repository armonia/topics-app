/**
 * ink-merge-gestures.spec.ts: click to ink on the everyday gestures that
 * `ink-latency.spec.ts` and `ink-scale.spec.ts` do not cover.
 *
 *   menu-open   click the add-pane "+" -> its menu rows are painted
 *   menu-close  press Escape on that menu -> its rows are gone from the screen
 *   pane-open   pick "Dashboard" in that menu -> the new pane is painted
 *   board-open  click the board tab from a chat -> a card's title is readable
 *
 * It does not judge: it writes its part of `test-results/ink-latency.json`
 * and `scripts/check-ink-latency.ts` (and `spec-flow check-perf`) compare it
 * with `ink-budget.json`. Gestures that cannot be measured by this probe are
 * listed under `excluded` in that file, each with its reason (card 37b02528).
 *
 * @covers PERF-02
 */
import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installInkStall, measureInk, median, type InkSample } from "./helpers/ink";
import { E2E_BASE } from "./helpers/test-server";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);

const SAMPLES = 5;
const STALL_MS = Number(process.env.INK_STALL_MS ?? 0);
const BOARD_ID = boardIdFor(`${canonicalTmpRoot()}/e2e-inkbench-gestures`);
const OUT_PATH = resolve(__dirname, "../../test-results/ink-latency.json");
const stamp = Date.now();
const round1 = (n: number) => Math.round(n * 10) / 10;

test.describe("INK: click to ink on the everyday gestures", () => {
  test.describe.configure({ timeout: 240_000 });

  test("measures menu open, pane open and board open", async ({ page, request, browser, baseURL }, testInfo) => {
    const topic = await createTopic(request, `E2E-Ink-G-${stamp}`);
    const cardTitle = `Ink gesture card ${stamp}`;
    await ensureBoardProject(request, BOARD_ID);
    const res = await request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, { data: { text: cardTitle, status: "todo" } });
    expect(res.ok(), "the board API refused to seed a card").toBe(true);
    const cardId = ((await res.json()) as { id: string }).id;
    try {
      const fresh = async () => {
        await resetPaneStore(request, [topic.id, "__board__"]);
        await page.goto("/");
        await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 30_000 });
        if (STALL_MS > 0) await installInkStall(page, STALL_MS);
      };
      const trigger = () => page.getByTestId("new-tab-button").first();

      // menu-open, then menu-close: what «+» opens is the new tab now, and its own command closes it.
      await fresh();
      const menuRow = page.getByTestId("new-tab-create-dashboard");
      const menuOpen: InkSample[] = [];
      const menuClose: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        menuOpen.push(
          await measureInk(page, {
            gesture: "pointerdown",
            target: { selector: '[data-testid="new-tab-create-dashboard"]' },
            act: () => trigger().click(),
          }),
        );
        menuClose.push(
          await measureInk(page, {
            gesture: "pointerdown",
            target: { selector: '[data-testid="new-tab-create-dashboard"]', gone: true },
            act: () => page.locator('[data-testid^="pane-tab-"][data-active="true"]').filter({ visible: true }).last().getByTestId("pane-tab-close").click(),
          }),
        );
        await expect(menuRow).toHaveCount(0, { timeout: 10_000 });
      }

      // pane-open: every sample runs in a BROWSER CONTEXT of its own. A reload is not enough: the client
      // keeps the panes it opened and merges them back, so the second sample would find the pane painted.
      const paneOpen: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        await resetPaneStore(request, [topic.id, "__board__"]);
        const context = await browser.newContext({ baseURL });
        // The client merges the panes it opened back from its own storage, so each page starts clean.
        await context.addInitScript(() => {
          try {
            localStorage.clear();
            sessionStorage.clear();
          } catch {
            // Storage not available on this origin.
          }
        });
        try {
          // Untimed warm-up in the same context: the pane's code is a lazy chunk, and its first download
          // (a cold start, 376 ms on the hosted runner) is not what "open a pane" costs every other time.
          const warm = await context.newPage();
          await warm.goto("/");
          await warm.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 30_000 });
          await warm.getByTestId("new-tab-button").first().click();
          await warm.getByTestId("new-tab-create-dashboard").click();
          await expect(warm.getByTestId("dashboard-pane")).toBeVisible({ timeout: 20_000 });
          // Measure on the SAME page, reloaded: a new page starts a renderer that compiles the chunk again, and
          // that compile (330 ms on the contended merge-queue runner) is page start-up, not the cost of the gesture.
          await resetPaneStore(request, [topic.id, "__board__"]);
          const fresh2 = warm;
          await fresh2.reload();
          await fresh2.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 30_000 });
          if (STALL_MS > 0) await installInkStall(fresh2, STALL_MS);
          await fresh2.getByTestId("new-tab-button").first().click();
          const row = fresh2.getByTestId("new-tab-create-dashboard");
          await expect(row).toBeVisible({ timeout: 10_000 });
          // Wait for a quiet main thread: the previous sample's context is still tearing down on a two-core
          // runner, and that load (not the pane's mount) read as ~100 ms on every sample after the first.
          await fresh2.evaluate(
            () =>
              new Promise<void>((done) => {
                const deadline = performance.now() + 5000;
                let last = performance.now();
                let calm = 0;
                const tick = (now: number) => {
                  calm = now - last <= 24 ? calm + 1 : 0;
                  last = now;
                  if (calm >= 60 || now > deadline) done();
                  else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              }),
          );
          paneOpen.push(
            await measureInk(fresh2, {
              gesture: "pointerdown",
              target: { selector: '[data-testid="dashboard-pane"]' },
              act: () => row.click(),
            }),
          );
        } finally {
          await context.close();
        }
      }

      // board-open: the board tab is resident under display:none while a chat is active.
      await fresh();
      await page.locator(`[data-pane-id="${topic.id}"]`).first().click();
      await expect(page.locator(`[data-testid="chat-panel"][aria-label="${topic.name} panel"]`).first()).toBeVisible({ timeout: 20_000 });
      const boardOpen: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        boardOpen.push(
          await measureInk(page, {
            gesture: "pointerdown",
            target: { selector: '[data-testid="kanban-board"]', text: cardTitle },
            act: () => page.locator('[data-pane-id="__board__"]').first().click(),
          }),
        );
        await page.locator(`[data-pane-id="${topic.id}"]`).first().click();
        await expect(page.getByTestId("kanban-board")).toBeHidden({ timeout: 10_000 });
      }

      const gestures: Record<string, unknown> = {};
      for (const [key, samples] of Object.entries({ "menu-open": menuOpen, "menu-close": menuClose, "pane-open": paneOpen, "board-open": boardOpen })) {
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
      testInfo.annotations.push({ type: "ink-gestures", description: JSON.stringify(gestures) });

      let current: { gestures?: Record<string, unknown> } = {};
      try {
        current = JSON.parse(readFileSync(OUT_PATH, "utf8"));
      } catch {
        // Nothing to merge into.
      }
      mkdirSync(resolve(__dirname, "../../test-results"), { recursive: true });
      writeFileSync(OUT_PATH, `${JSON.stringify({ ...current, gestures: { ...(current.gestures ?? {}), ...gestures } }, null, 2)}\n`);
    } finally {
      await deleteTask(request, BOARD_ID, cardId).catch(() => {});
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });
});
