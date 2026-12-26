import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

/**
 * long-session-growth.spec.ts - THE BENCH for what a session accumulates.
 *
 * @covers LEAK-01
 * It is not the gate: the gate is `scripts/check-session-growth.ts`.
 *
 * WHY. The goal asks for no meaningful progressive heap, DOM node, listener or
 * process growth during long sessions, and this app is a long session by
 * construction: it is left open for days, panes are opened and closed, topics
 * are switched, messages stream in. Every gate in this repo measures a single
 * moment instead: bundle bytes at build time, latency of one gesture, frames of
 * one scroll. A leak is invisible to all of them by definition, because a leak
 * is a DERIVATIVE and they all take one sample.
 *
 * WHAT A CYCLE IS. Three interactions repeated N times, chosen because each one
 * mounts and unmounts something different:
 *
 *   switch topic     tab A, tab B, tab A. Panes stay resident under
 *                    `display:none`, so this exercises reveal and hide rather
 *                    than construction.
 *   close and reopen a pane   the real mount and unmount: a chat pane holds a
 *                    WebSocket subscription, observers, virtualiser state. If
 *                    anything survives its own panel, it survives here.
 *   stream a burst   messages posted server side and delivered over the live
 *                    WebSocket, which is the fan-out path plus the transcript
 *                    append.
 *
 * WHY A RATIO AND NOT A NUMBER. An absolute megabyte figure is a fact about the
 * machine that took it, and would have to be refitted on every laptop and every
 * CI runner. Cycle 50 divided by cycle 5 is a fact about the CODE: it says the
 * app stopped growing after warm-up, whatever the absolute values are. Cycle 5
 * and not cycle 1 because the first cycles are warm-up: lazy chunks, the first
 * paint of every pane type, caches filling. Measuring against cycle 1 would call
 * that growth a leak.
 *
 * WHY GC BEFORE EVERY SAMPLE. Without a forced collection the heap reading is
 * whatever V8 has not bothered to reclaim, which moves by tens of megabytes
 * between two identical states. `HeapProfiler.collectGarbage` makes the number
 * mean "retained", which is the only thing a leak test can talk about.
 *
 * WHAT IS KNOWN TO GROW ON PURPOSE, so nobody reads it as a defect: the
 * transcript keeps the messages this bench streams into it (2 per cycle), and
 * that is retained state the app is supposed to hold. It is bounded and small
 * next to the app's own footprint, the DOM does not grow with it because the
 * transcript is virtualised, and the number of messages is written into the JSON
 * so the reader can size it.
 *
 * THIS FILE ASSERTS NO THRESHOLD. It fails only when the BENCH did not work:
 * cycles that did not run, a pane that never came back, a heap reading of zero.
 * The budget lives in `scripts/session-growth-baseline.json` and is applied by
 * `scripts/check-session-growth.ts`.
 *
 * WEBKIT. The same spec runs in the `webkit` project, the engine of the desktop
 * shell, where there is no CDP and no `performance.memory`. Heap and listeners
 * do not exist there, so the sample is what the page can count by itself: the
 * attached DOM, and the DOM that LEFT the document but is still referenced. The
 * second one is a MutationObserver that keeps a WeakRef to every removed subtree
 * of at least `DETACHED_MIN_NODES` elements (installed before the app loads);
 * a sample counts those still alive after `settleGc`. JavaScriptCore cannot be
 * asked to collect from the page, so `settleGc` asks Playwright
 * (`page.requestGC`) for full collections until the count stops falling: it can only fall while no new subtree
 * is removed, so two equal readings in a row mean the collector has done what
 * it was going to do. The judged ratio is attached + detached-alive ("live
 * nodes"), the analogue of Chromium's `Nodes`. The run is longer and its
 * baseline sample later, both read from the `webkit` profile in the baseline
 * JSON, so there is one source for the protocol and the budget that judges it.
 *
 * HOW TO SEE IT GO RED. `TOPICS_GROWTH_LEAK_NODES=120` appends 120 retained
 * nodes, listeners and payloads per cycle: a real leak of exactly the shape this
 * bench claims to catch, growing all three metrics at once.
 */

const BASE = E2E_BASE;

/** The WebKit protocol (cycles, baseline cycle) lives next to the budget that judges it. */
const WEBKIT_PROFILE = (
  JSON.parse(readFileSync(resolve(__dirname, "../../scripts/session-growth-baseline.json"), "utf8")) as {
    webkit: { cycles: number; baseline_cycle: number };
  }
).webkit;

/** Smallest removed subtree the WebKit census follows: a pane or a list, not a tooltip. */
const DETACHED_MIN_NODES = 20;
/** Chromium: cycles per run and the warm-up boundary the ratio is taken from. */
const CHROMIUM_CYCLES = Number(process.env.TOPICS_GROWTH_CYCLES || 50);
const CHROMIUM_SAMPLE_FLOOR = 5;
/** Messages posted into the open chat per cycle. */
const BURST = 2;
/** Retained nodes appended per cycle by the falsification lever. Zero = nothing injected. */
const LEAK_NODES = Number(process.env.TOPICS_GROWTH_LEAK_NODES || 0);

/** One file per engine: the nightly runs this spec on both in the same checkout. */
const outPathFor = (engine: "chromium" | "webkit"): string =>
  resolve(
    process.env.TOPICS_GROWTH_OUT?.trim() ||
      (engine === "webkit"
        ? "test-results/session-growth-measure-webkit.json"
        : "test-results/session-growth-measure.json"),
  );

interface Sample {
  cycle: number;
  /** Zero on WebKit, which has no heap reading. */
  heap_bytes: number;
  dom_nodes: number;
  listeners: number;
  /**
   * The renderer's own node count. It sees nodes that are DETACHED but still
   * referenced by JavaScript, which `getElementsByTagName` cannot: reported so a
   * detached-subtree leak is visible in the artefact even though the judged
   * ratio uses the attached count.
   */
  retained_nodes: number;
  documents: number;
  /** WebKit only: elements under removed subtrees that are still alive after `settleGc`. */
  detached_nodes?: number;
  detached_roots?: number;
}

interface CdpMetrics {
  metrics: Array<{ name: string; value: number }>;
}

type LeakWindow = Window & {
  __topicsGrowthLeak?: Array<{ node: Element; payload: string }>;
  __topicsDetached?: () => { roots: number; nodes: number };
};

/**
 * WebKit census of removed subtrees, run in the page before the app loads.
 *
 * Self-contained on purpose: `addInitScript` serialises it, so it cannot reach
 * anything of this file. `__topicsDetached()` prunes the entries that were
 * collected or came back into the document, and reports the rest.
 */
function installDetachedCensus(minNodes: number): void {
  const entries: Array<{ ref: WeakRef<Element>; nodes: number }> = [];
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.removedNodes) {
        if (n.nodeType !== 1) continue;
        const el = n as Element;
        // Moved, not removed: it is connected again by the time the batch runs.
        if (el.isConnected) continue;
        const nodes = el.getElementsByTagName("*").length + 1;
        if (nodes >= minNodes) entries.push({ ref: new WeakRef(el), nodes });
      }
    }
  }).observe(document, { childList: true, subtree: true });
  (window as LeakWindow).__topicsDetached = () => {
    let roots = 0;
    let nodes = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const el = entries[i].ref.deref();
      if (!el || el.isConnected) {
        entries.splice(i, 1);
        continue;
      }
      roots++;
      nodes += entries[i].nodes;
    }
    return { roots, nodes };
  };
}

/**
 * Full collections until the detached count stops falling, then that count.
 *
 * Each round asks the engine for a full collection, then yields a macrotask so
 * the WeakRefs can be cleared. Stops after two readings
 * in a row that agree (the count cannot rise: nothing is removed meanwhile) or
 * after `MAX_ROUNDS`, whichever is first.
 */
async function settleGc(page: Page): Promise<{ roots: number; nodes: number }> {
  // Allocation pressure alone did not force a FULL collection: JSC often ran an
  // eden one, two readings agreed by chance and the loop stopped with garbage
  // still counted (live nodes x1.03 .. x3.2 on identical code, 11 Dec).
  // `page.requestGC()` asks the engine itself for a full collection.
  const read = (): Promise<{ roots: number; nodes: number }> =>
    page.evaluate(async () => {
      // A macrotask first: WeakRefs are only cleared at the end of a job.
      await new Promise((r) => setTimeout(r, 50));
      return (window as LeakWindow).__topicsDetached?.() ?? { roots: -1, nodes: -1 };
    });
  const MAX_ROUNDS = 6;
  let prev = await read();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    await page.requestGC();
    const now = await read();
    if (now.nodes === prev.nodes && round > 0) return now;
    prev = now;
  }
  return prev;
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** WebKit sample: attached DOM plus the removed subtrees still alive after a settled GC. */
async function takeWebkitSample(page: Page, cycle: number): Promise<Sample> {
  const detached = await settleGc(page);
  const dom_nodes = await page.evaluate(() => document.getElementsByTagName("*").length);
  return {
    cycle,
    heap_bytes: 0,
    dom_nodes,
    listeners: 0,
    retained_nodes: dom_nodes + detached.nodes,
    documents: 1,
    detached_nodes: detached.nodes,
    detached_roots: detached.roots,
  };
}

/**
 * One sample, after a forced collection.
 *
 * Heap and listeners come from CDP because there is no other honest source:
 * `performance.memory` is coarse and gated, and counting listeners from the page
 * is impossible once a library attaches them. DOM nodes are counted in the page
 * on purpose, so the headline number is the one anybody can reproduce in a
 * console.
 */
async function takeSample(page: Page, cdp: CDPSession, cycle: number): Promise<Sample> {
  await cdp.send("HeapProfiler.collectGarbage");
  const raw = (await cdp.send("Performance.getMetrics")) as unknown as CdpMetrics;
  const byName = new Map(raw.metrics.map((m) => [m.name, m.value]));
  const dom_nodes = await page.evaluate(() => document.getElementsByTagName("*").length);
  return {
    cycle,
    heap_bytes: byName.get("JSHeapUsedSize") ?? 0,
    dom_nodes,
    listeners: byName.get("JSEventListeners") ?? 0,
    retained_nodes: byName.get("Nodes") ?? 0,
    documents: byName.get("Documents") ?? 0,
  };
}

/**
 * The injected leak: retained nodes, retained listeners, retained bytes.
 *
 * Every piece is held by a global array, so a forced collection cannot reclaim
 * it, and the payload carries the running index so V8 cannot dedupe identical
 * strings and quietly flatten the heap growth this is meant to produce.
 */
async function injectLeak(page: Page, count: number): Promise<void> {
  if (count <= 0) return;
  await page.evaluate((n: number) => {
    const w = window as LeakWindow;
    if (!w.__topicsGrowthLeak) w.__topicsGrowthLeak = [];
    let host = document.getElementById("topics-growth-leak");
    if (!host) {
      host = document.createElement("div");
      host.id = "topics-growth-leak";
      host.style.display = "none";
      document.body.appendChild(host);
    }
    for (let i = 0; i < n; i++) {
      const node = document.createElement("span");
      const payload = `leak-${w.__topicsGrowthLeak.length}-`.repeat(64);
      node.textContent = "x";
      node.addEventListener("click", () => {
        void payload.length;
      });
      host.appendChild(node);
      w.__topicsGrowthLeak.push({ node, payload });
    }
  }, count);
}

test.describe("@nightly Long session - heap, DOM and listener growth", () => {
  // Fifty cycles on Chromium, a hundred and fifty on WebKit, each closing a pane
  // through its 3 s soft confirm: this bench is measured in minutes by design.
  // It is a long-session test.
  test.describe.configure({ timeout: 1_500_000 });

  const stamp = Date.now();
  let topicA: { id: string; name: string };
  let topicB: { id: string; name: string };
  const seededA = `growth-seed-A-${stamp}`;
  const seededB = `growth-seed-B-${stamp}`;

  /** The chat session key of a topic: `topic:` plus the first 8 chars of its id. */
  const sessionKeyOf = (id: string): string => `topic:${id.slice(0, 8)}`;

  test.beforeAll(async ({ request }) => {
    topicA = await createTopic(request, `E2E-Growth-A-${stamp}`);
    topicB = await createTopic(request, `E2E-Growth-B-${stamp}`);
    // Both chats start with content: an empty transcript takes a one-off mount
    // cost the first time it stops being empty, and paying it inside cycle 1
    // would show up as growth that never repeats.
    await seedMessage(request, { sessionKey: sessionKeyOf(topicA.id), role: "user", content: seededA });
    await seedMessage(request, { sessionKey: sessionKeyOf(topicB.id), role: "user", content: seededB });
  });

  test.afterAll(async ({ request }) => {
    for (const t of [topicA, topicB]) if (t) await deleteTopic(request, t.id).catch(() => {});
  });

  // `@nightly` on the test title as well as the describe: the PR tier excludes
  // it with `grepInvert: /@nightly/`, which is where every other tagged test in
  // this suite carries it. Ten minutes of cycles do not belong on the
  // pull-request path; the gate script runs this on demand.
  test("does not grow across cycles of the same interaction @nightly", async ({ page, browserName }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "LEAK-01" });
    const engine = browserName === "webkit" ? "webkit" : "chromium";
    const CYCLES = engine === "webkit" ? Number(process.env.TOPICS_GROWTH_CYCLES || WEBKIT_PROFILE.cycles) : CHROMIUM_CYCLES;
    const SAMPLE_FLOOR = engine === "webkit" ? WEBKIT_PROFILE.baseline_cycle : CHROMIUM_SAMPLE_FLOOR;
    const OUT_PATH = outPathFor(engine);
    if (engine === "webkit") await page.addInitScript(installDetachedCensus, DETACHED_MIN_NODES);
    await resetPaneStore(page.request, [topicA.id, topicB.id]);
    await page.goto("/");
    await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 20_000 });

    // WebKit has no CDP: its sample comes from the page itself (`takeWebkitSample`).
    let cdp: CDPSession | null = null;
    if (engine === "chromium") {
      cdp = await page.context().newCDPSession(page);
      await cdp.send("Performance.enable");
      await cdp.send("HeapProfiler.enable");
    }

    const tabBar = page.locator('[data-testid="panel-tab-bar"]').first();
    const tabOf = (id: string) => tabBar.locator(`[data-pane-id="${id}"]`);
    const panelOf = (name: string) => `[data-testid="chat-panel"][aria-label="${name} panel"]`;
    const contentOf = (name: string) => `${panelOf(name)} [data-message-id]`;

    /**
     * The text that proves chat A is on screen RIGHT NOW.
     *
     * It has to move, and that is not a detail: `streamBurst` appends two
     * messages to A per cycle, the transcript is virtualised and stays pinned to
     * the bottom, so the SEEDED message - the oldest one - leaves the DOM as soon
     * as the conversation outgrows the window. Anchoring on it made the bench die
     * mid-run at `showPane(topicA, seededA)` with «element(s) not found» after a
     * handful of cycles, while two cycles passed happily: five messages all fit,
     * forty do not. The bench was measuring nothing and blaming the app.
     *
     * So the anchor follows the conversation: the seed until the first burst, the
     * last message streamed after that. B never grows, so B keeps its seed.
     */
    let ancoraA = seededA;

    const showPane = async (t: { id: string; name: string }, text: string): Promise<void> => {
      // Bounded on purpose, like every action in this file: see closeAndReopenB.
      await tabOf(t.id).first().click({ timeout: 10_000 });
      await expect(
        page.locator(contentOf(t.name), { hasText: text }).first(),
      ).toBeVisible({ timeout: 20_000 });
    };

    // Untimed warm-up over both chats: opening a chat for the FIRST time is a
    // different and much more expensive thing than switching between two open
    // ones, and it must not land inside cycle 1.
    await showPane(topicA, seededA);
    await showPane(topicB, seededB);
    await showPane(topicA, seededA);

    let panesReopened = 0;
    let messagesStreamed = 0;

    /**
     * Close pane B and bring it back.
     *
     * Reopened from the command palette and NOT from the sidebar, and the reason
     * is a real trap: closing a standalone chat archives its topic, and the
     * unified sidebar hard-skips archived standalone chats. The row is simply
     * gone, so a sidebar click would fail on cycle 1 for a reason that has
     * nothing to do with leaks.
     *
     * The palette must be SEARCHED and not just opened, and that distinction is
     * what kept this bench from ever recording a baseline. On an empty query the
     * palette draws three sections and none of them is a topic list: recent
     * projects on the left, «create» and «recently closed» on the right
     * (CommandPalette.tsx, the `!query.trim()` branch). The recently-closed row
     * is labelled `record.pane.title || config?.label || paneType`, so a chat
     * pane that never got a title reads «Chat» and the topic's NAME appears
     * nowhere. Typing switches to the search branch, and that one includes
     * archived topics on purpose - the comment above `topicItems` says so.
     *
     * Every action below carries an explicit timeout, and that is the other half
     * of the fix. `playwright.config.ts` sets no `actionTimeout`, so Playwright's
     * default of 0 applies: an unbounded click. Combined with the 1_500_000 ms
     * this describe gives itself, a locator that can never resolve does not fail,
     * it STOPS - for twenty-five minutes, with no artefact and no name. That is
     * exactly what happened on 2026-08-15: 41 minutes, no sample written, and
     * cutting the run to six cycles changed nothing because the bound was never
     * the cycle count. A bench that cannot say which locator it is stuck on is a
     * bench nobody can fix.
     */
    const closeAndReopenB = async (): Promise<void> => {
      const tab = tabOf(topicB.id).first();
      await tab.hover({ timeout: 10_000 });
      // `force`: this click is not verifying reachability, it is operating a
      // control the hover just revealed. The close is a 3 s soft confirm, so the
      // wait below is generous on purpose.
      await tab.locator("button").last().click({ force: true, timeout: 10_000 });
      await expect(tabOf(topicB.id)).toHaveCount(0, { timeout: 15_000 });

      await page.keyboard.press("Meta+k");
      const palette = page.locator('[data-testid="command-palette"]');
      await expect(palette).toBeVisible({ timeout: 10_000 });
      // The name goes in the box: see the docstring. Without it the option this
      // click wants does not exist and the click waits forever.
      await palette.getByTestId("browser-new-tab-input").fill(topicB.name, { timeout: 10_000 });
      const riga = palette.getByRole("option").filter({ hasText: topicB.name }).first();
      await expect(riga).toBeVisible({ timeout: 10_000 });
      await riga.click({ timeout: 10_000 });
      // The palette must be GONE before the cycle moves on: it is an overlay, and
      // the next action in the loop is a click on a tab underneath it.
      await expect(palette).toBeHidden({ timeout: 10_000 });
      await expect(tabOf(topicB.id)).toHaveCount(1, { timeout: 15_000 });
      panesReopened++;
    };

    const streamBurst = async (cycle: number): Promise<void> => {
      let last = "";
      for (let k = 0; k < BURST; k++) {
        last = `growth-c${cycle}-${k}-${stamp}`;
        const res = await page.request.post(`${BASE}/api/topics/${topicA.id}/system-message`, {
          data: { content: last },
        });
        expect(res.ok(), "the server refused to stream a message").toBe(true);
        messagesStreamed++;
      }
      // The LAST message painted is the proof the burst arrived over the live
      // socket. Waiting on the count instead would pass on a transcript that
      // never repainted.
      await expect(
        page.locator(contentOf(topicA.name), { hasText: last }).first(),
      ).toBeVisible({ timeout: 30_000 });
      // …and from here on it is also the only text of A guaranteed to still be
      // in the DOM: see `ancoraA`.
      ancoraA = last;
    };

    const samples: Sample[] = [];
    // Chromium: 5, 10, 20, 30, 40, 50. WebKit: the baseline cycle, then evenly to the end.
    const sampleAt = new Set<number>(
      engine === "webkit"
        ? [SAMPLE_FLOOR, ...[0.4, 0.6, 0.8, 0.9].map((f) => Math.round(CYCLES * f)), CYCLES]
        : [SAMPLE_FLOOR, 10, 20, 30, 40, CYCLES],
    );
    let cyclesCompleted = 0;

    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      await showPane(topicB, seededB);
      await showPane(topicA, ancoraA);
      await closeAndReopenB();
      await showPane(topicA, ancoraA);
      await streamBurst(cycle);
      await injectLeak(page, LEAK_NODES);
      cyclesCompleted++;
      if (sampleAt.has(cycle)) {
        samples.push(cdp ? await takeSample(page, cdp, cycle) : await takeWebkitSample(page, cycle));
      }
    }

    const first = samples.find((s) => s.cycle === SAMPLE_FLOOR);
    const last = samples[samples.length - 1];
    expect(first, `no sample was taken at cycle ${SAMPLE_FLOOR}`).toBeDefined();
    expect(last, "no final sample was taken").toBeDefined();
    // The three ways this bench can stop measuring while staying green. A zero
    // heap means CDP answered with nothing, and a ratio over zero is infinity.
    if (engine === "chromium") {
      expect(first!.heap_bytes, "the heap reading is zero: CDP measured nothing").toBeGreaterThan(0);
    } else {
      // The census is a WeakRef table filled by an init script: -1 means the script never ran.
      expect(first!.detached_nodes, "the detached-node census never ran in the page").toBeGreaterThanOrEqual(0);
    }
    expect(first!.dom_nodes, "the page has no DOM: nothing was loaded").toBeGreaterThan(100);
    expect(cyclesCompleted, "no cycle completed").toBe(CYCLES);

    const ratio = (pick: (s: Sample) => number): number => round(pick(last!) / pick(first!));

    const measure = {
      $schema: "session-growth-v1",
      engine,
      surface: "chat panes, tab switching and streamed messages",
      measured_at: new Date().toISOString(),
      leak_injected_nodes: LEAK_NODES,
      protocol: {
        cycles: CYCLES,
        baseline_cycle: SAMPLE_FLOOR,
        final_cycle: last!.cycle,
        burst_per_cycle: BURST,
        cycle: "switch to B, back to A, close B and reopen it from the palette, stream a burst into A",
        gc:
          engine === "webkit"
            ? "allocation pressure until the detached-node count stops falling, before every sample"
            : "HeapProfiler.collectGarbage before every sample",
      },
      // WebKit has no heap and no listener reading: the keys are absent, not zero,
      // so the gate cannot mistake a missing metric for a flat one.
      ratio:
        engine === "webkit"
          ? { dom_nodes: ratio((s) => s.dom_nodes), retained_nodes: ratio((s) => s.retained_nodes) }
          : {
              heap: ratio((s) => s.heap_bytes),
              dom_nodes: ratio((s) => s.dom_nodes),
              listeners: ratio((s) => s.listeners),
              retained_nodes: ratio((s) => s.retained_nodes),
            },
      witness: {
        cycles_completed: cyclesCompleted,
        panes_reopened: panesReopened,
        messages_streamed: messagesStreamed,
        gc_forced: true,
        first: first!,
        last: last!,
      },
      samples,
    };

    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, `${JSON.stringify(measure, null, 2)}\n`);
    const ratios = Object.entries(measure.ratio)
      .map(([k, v]) => `${k} x${v}`)
      .join(", ");
    testInfo.annotations.push({
      type: "session-growth",
      description: `${engine}: ${ratios} over ${CYCLES} cycles`,
    });
    console.log(`[growth] ${engine} cycle ${SAMPLE_FLOOR} -> ${last!.cycle}: ${ratios} -> ${OUT_PATH}`);
  });
});
