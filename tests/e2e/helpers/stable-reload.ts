/**
 * A RELOAD OF WHAT IS ALREADY OPEN MOVES NOTHING.
 *
 * The contract of a return: the first frame that shows an element shows it
 * where it was before the reload, and every later frame keeps it there. What
 * decides a position is therefore known to the device, not awaited from the
 * network. To prove that, a caller slows its own network down first: a layout
 * that waits for an answer then moves in plain sight.
 *
 * Generic on purpose: selectors in, no knowledge of the page. Built on the
 * frame probe, which samples from the first frame of the document.
 */
import { expect, type Page } from "@playwright/test";
import { armFrameProbe, presentSamples, readTimeline, type Timeline } from "./frame-probe";

export interface StableReloadOptions {
  /** How long to keep watching after the reload: past the slowest answer the page waits for. */
  watchMs?: number;
  /** Pixels a sample may differ by: subpixel rounding, not movement. */
  tolerance?: number;
  /** Compare the first frame with the page before the reload too. */
  sameAsBefore?: boolean;
}

type Box = { x: number; y: number; w: number; h: number };
const EDGES = ["x", "y", "w", "h"] as const;

/** Lets the page draw for `ms` after the first watched element shows: an observation window counted on its own frames. */
export async function watchFrames(page: Page, watch: Record<string, string>, ms: number): Promise<void> {
  const [key] = Object.keys(watch);
  await page.waitForFunction(({ k, span }) => {
    const frames = window.__fp?.frames ?? [];
    const first = frames.find((f) => (f.els[k!]?.h ?? 0) > 0);
    return !!first && frames[frames.length - 1]!.t - first.t >= span;
  }, { k: key, span: ms }, { timeout: ms + 20_000 });
}

/**
 * Reloads `page` and fails, naming the element, the frame and the distance, if
 * one of `watch` (name -> CSS selector) moved, resized, faded, vanished, or
 * came later than the others. Returns the timeline for more checks.
 */
export async function expectStableReload(page: Page, watch: Record<string, string>, { watchMs = 3000, tolerance = 0.5, sameAsBefore = true }: StableReloadOptions = {}): Promise<Timeline> {
  const before = await page.evaluate((w) => Object.fromEntries(Object.entries(w).map(([key, sel]) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return [key, r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null];
  })), watch) as Record<string, Box | null>;
  await armFrameProbe(page, watch);
  await page.reload({ waitUntil: "commit" });
  await watchFrames(page, watch, watchMs);
  const timeline = await readTimeline(page, null);

  const faults: string[] = [];
  const firstSeen: Record<string, number> = {};
  for (const key of Object.keys(watch)) {
    const samples = presentSamples(timeline, key);
    const first = samples[0];
    if (!first) { faults.push(`${key}: not on screen after the reload`); continue; }
    firstSeen[key] = first.t;
    const origin = sameAsBefore ? before[key] : first;
    if (!origin) { faults.push(`${key}: was not on screen before the reload`); continue; }
    const moved = samples.find((s) => EDGES.some((e) => Math.abs(s[e] - origin[e]) > tolerance));
    if (moved) faults.push(`${key}: ${EDGES.map((e) => `${e} ${origin[e].toFixed(1)}->${moved[e]}`).join(", ")} at ${Math.round(moved.t - first.t)} ms after it appeared`);
    const faded = samples.find((s) => Math.abs(s.op - samples[samples.length - 1]!.op) > 0.01);
    if (faded) faults.push(`${key}: opacity ${faded.op} at ${Math.round(faded.t - first.t)} ms`);
    if (new Set(samples.map((s) => s.id)).size > 1) faults.push(`${key}: drawn again as a new element`);
    const gone = timeline.frames.filter((f) => f.t > first.t && !((f.els[key]?.h ?? 0) > 0)).length;
    if (gone > 0) faults.push(`${key}: missing for ${gone} frames after it appeared`);
  }
  const start = Math.min(...Object.values(firstSeen));
  for (const [key, t] of Object.entries(firstSeen)) if (t > start) faults.push(`${key}: appeared ${Math.round(t - start)} ms after the first element`);
  expect(faults, "the reload moved what was already open").toEqual([]);
  return timeline;
}
