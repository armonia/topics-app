/**
 * THE SHAPE AND MOTION CONTRACT, as measurements any surface can be held to.
 *
 * Seven judgements, each on what is PAINTED, each taking locators and nothing
 * about the app that draws them:
 *  - expectStableShape   an element that changes state keeps its form;
 *  - expectOneMotion     everything a gesture moves starts and ends together,
 *                        and nothing jumps on the way;
 *  - expectHeld          what the gesture is not about keeps one value throughout;
 *  - expectScrollbarClear a scroll indicator never covers the content;
 *  - expectEvenRhythm    neighbours are one step apart, all of them;
 *  - expectScrollbarGrips the thumb is wide enough to take and drags the content;
 *  - expectFinalFirstFrame what is drawn once is drawn in its place.
 */
import { expect, type Locator } from "@playwright/test";
import { presentSamples, type Timeline } from "./frame-probe";

/** Two 60Hz frames, and a little for the clock of the sampler itself. */
export const TWO_FRAMES_MS = 36;
/** Past this between two frames the page painted nothing: a stalled runner, not a jump. */
const STALL_MS = 50;

export interface Shape { radius: string[]; left: number; width: number }

/** The form of an element: its four corners and its place across the page. */
export async function readShape(target: Locator): Promise<Shape> {
  return target.evaluate((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius],
      left: Math.round(r.left * 10) / 10,
      width: Math.round(r.width * 10) / 10,
    };
  });
}

/** `change` puts the element in its other state: same corners, same inset, same width. */
export async function expectStableShape(target: Locator, change: () => Promise<unknown>, what: string): Promise<void> {
  const before = await readShape(target);
  await change();
  await expect.poll(() => readShape(target), { message: `${what} keeps its shape`, timeout: 5_000 }).toEqual(before);
}

/** What to follow: a locator, and the number read from it on each frame. */
export interface Follow { target: Locator; read: "top" | "bottom" | "height" | "width" | "opacity" | "groundOpacity" | "turn" }

type Sample = { t: number; v: Record<string, number | null> };

/**
 * Reads every followed number on every frame while `act` runs, armed before
 * it. An element born during the gesture is picked up when it appears, if its
 * locator is one the page can resolve then: pass `late` selectors for those.
 */
export async function sampleFrames(
  follow: Record<string, Follow>,
  act: () => Promise<unknown>,
  { ms = 700, late = {} }: { ms?: number; late?: Record<string, { selector: string; read: Follow["read"] }> } = {},
): Promise<Sample[]> {
  const entries = Object.entries(follow);
  const page = entries[0]![1].target.page();
  const handles = await Promise.all(entries.map(([, f]) => f.target.elementHandle()));
  await page.evaluate(
    ({ els, late }) => {
      const w = window as unknown as { __motion?: { out: unknown[]; stopAt: number; done: boolean } };
      const state = { out: [] as unknown[], stopAt: Infinity, done: false };
      w.__motion = state;
      const value = (el: Element | null, read: string): number | null => {
        if (!el?.isConnected) return null;
        const r = el.getBoundingClientRect();
        if (read === "top") return r.top;
        if (read === "bottom") return r.bottom;
        if (read === "height") return r.height;
        if (read === "width") return r.width;
        if (read === "groundOpacity") return Number(getComputedStyle(el, "::before").opacity);
        if (read === "opacity") {
          let o = 1;
          for (let n: Element | null = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
          return o;
        }
        const cs = getComputedStyle(el);
        const m = new DOMMatrixReadOnly(cs.transform);
        return (parseFloat(cs.rotate) || 0) + (Math.atan2(m.b, m.a) * 180) / Math.PI;
      };
      const tick = (now: number) => {
        const v: Record<string, number | null> = {};
        for (const e of els) v[e.key] = value(e.el as Element | null, e.read);
        for (const [key, l] of Object.entries(late)) v[key] = value(document.querySelector(l.selector), l.read);
        state.out.push({ t: now, v });
        if (performance.now() >= state.stopAt) state.done = true;
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
    { els: entries.map(([key, f], i) => ({ key, el: handles[i], read: f.read })), late },
  );
  await page.waitForFunction(() => ((window as unknown as { __motion: { out: unknown[] } }).__motion.out.length > 1));
  await act();
  // Counted from the gesture, not from the arming: a slow driver may press late.
  await page.evaluate((ms) => { (window as unknown as { __motion: { stopAt: number } }).__motion.stopAt = performance.now() + ms; }, ms);
  await page.waitForFunction(() => (window as unknown as { __motion: { done: boolean } }).__motion.done, undefined, { timeout: ms + 10_000 });
  return page.evaluate(() => (window as unknown as { __motion: { out: unknown[] } }).__motion.out) as Promise<Sample[]>;
}

export interface Trip { start: number; end: number; from: number; to: number; maxStep: number; backwards: number; steps: number }

/** When one number left its first value, when it reached its last, and how it went. */
export function trip(samples: Sample[], key: string): Trip | null {
  const seen = samples.filter((s) => s.v[key] !== null && s.v[key] !== undefined).map((s) => ({ t: s.t, v: s.v[key]! }));
  if (seen.length < 2) return null;
  const from = seen[0]!.v;
  const to = seen[seen.length - 1]!.v;
  const span = Math.abs(to - from);
  const tolerance = Math.max(span * 0.004, 0.002);
  const first = seen.findIndex((s) => Math.abs(s.v - from) > tolerance);
  let last = seen.length - 1;
  while (last > 0 && Math.abs(seen[last - 1]!.v - to) <= tolerance) last--;
  let maxStep = 0;
  let backwards = 0;
  for (let i = 1; i < seen.length; i++) {
    const step = seen[i]!.v - seen[i - 1]!.v;
    if (seen[i]!.t - seen[i - 1]!.t <= STALL_MS) maxStep = Math.max(maxStep, Math.abs(step));
    backwards = Math.max(backwards, -step * Math.sign(to - from));
  }
  const mid = seen.filter((s) => Math.abs(s.v - from) > tolerance && Math.abs(s.v - to) > tolerance).length;
  return { start: seen[Math.max(0, first)]!.t, end: seen[last]!.t, from, to, maxStep, backwards, steps: mid };
}

/** The longest gap between two painted frames of the sampling, in ms. */
export function longestFrame(samples: Sample[]): number {
  return Math.max(...samples.slice(1).map((s, i) => s.t - samples[i]!.t));
}

/**
 * Every followed number changes, travels through intermediate values, never
 * goes back or carries most of its way in one frame, and all of them leave and
 * arrive within two frames of each other.
 */
export function expectOneMotion(samples: Sample[], keys: string[], toleranceMs = TWO_FRAMES_MS): void {
  const trips = keys.map((key) => ({ key, ...trip(samples, key)! }));
  const told = JSON.stringify(trips.map((t) => ({ ...t, start: Math.round(t.start - samples[0]!.t), end: Math.round(t.end - samples[0]!.t) })));
  // A frame the runner lost widens the tolerance by itself: nothing was painted in it.
  const slack = Math.max(toleranceMs, longestFrame(samples) + 4);
  for (const t of trips) {
    const span = Math.abs(t.to - t.from);
    expect(span, `${t.key} changes: ${told}`).toBeGreaterThan(0);
    // A slow runner may paint fewer than three frames in the whole trip: every one it painted must be on the way.
    const painted = samples.filter((s) => s.t > t.start && s.t < t.end).length;
    expect(t.end - t.start, `${t.key} takes its time, it does not snap: ${told}`).toBeGreaterThan(100);
    expect(t.steps, `${t.key} travels, it does not snap: ${told}`).toBeGreaterThanOrEqual(Math.min(3, painted));
    expect(t.maxStep, `${t.key} makes no jump: ${told}`).toBeLessThanOrEqual(span * 0.5);
    expect(t.backwards, `${t.key} never goes back: ${told}`).toBeLessThanOrEqual(Math.max(span * 0.01, 0.01));
  }
  const starts = trips.map((t) => t.start);
  const ends = trips.map((t) => t.end);
  expect(Math.max(...starts) - Math.min(...starts), `all start together: ${told}`).toBeLessThanOrEqual(slack);
  expect(Math.max(...ends) - Math.min(...ends), `all end together: ${told}`).toBeLessThanOrEqual(slack);
}

/** Drawn in every frame, always at the same value. */
export function expectHeld(samples: Sample[], key: string): void {
  const values = [...new Set(samples.map((s) => { const v = s.v[key]; return v === null || v === undefined ? null : Math.round(v * 10) / 10; }))];
  expect(values, `${key} keeps one value through ${samples.length} frames`).toHaveLength(1);
  expect(values[0], `${key} is drawn`).not.toBeNull();
}

/** The indicator shares no pixel column with any card, and stays inside the container. */
export async function expectScrollbarClear(thumb: Locator, cards: Locator, container: Locator): Promise<void> {
  const box = (await thumb.boundingBox())!;
  const edge = (await container.boundingBox())!;
  const rects = await cards.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => r.right));
  expect(rects.length, "there are cards to measure").toBeGreaterThan(0);
  expect(box.width, "the indicator is drawn").toBeGreaterThan(0);
  expect(box.x, "the indicator starts past every card").toBeGreaterThanOrEqual(Math.max(...rects));
  expect(box.x + box.width, "the indicator stays inside").toBeLessThanOrEqual(edge.x + edge.width);
}

/** The step between two rows of an open project: closer than two cards, 3px with a mouse and 4 with a finger (LAYOUT-47). */
export const projectStep = (touch = false) => (touch ? 4 : 3);

/** The painted boxes, top to bottom, are one step apart. A row's transparent border is not painted. */
export async function expectEvenRhythm(rows: Locator, step: number, what: string): Promise<number[]> {
  const gaps = await rows.evaluateAll((els) => {
    const drawn = els
      .map((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const inside = cs.backgroundClip === "padding-box";
        return {
          top: r.top + (inside ? parseFloat(cs.borderTopWidth) : 0),
          bottom: r.bottom - (inside ? parseFloat(cs.borderBottomWidth) : 0),
          height: r.height,
        };
      })
      .filter((r) => r.height > 0)
      .sort((a, b) => a.top - b.top);
    return drawn.slice(1).map((r, i) => Math.round((r.top - drawn[i]!.bottom) * 10) / 10);
  });
  expect(gaps.length, `${what}: rows to measure`).toBeGreaterThan(0);
  expect(gaps.filter((g) => Math.abs(g - step) > 0.5), `${what}: one step of ${step}px, measured ${JSON.stringify(gaps)}`).toEqual([]);
  return gaps;
}

/** The least width a pointer can take a thumb by, whatever its drawing. */
export const GRIP_PX = 12;

/**
 * Taking the thumb anywhere across `GRIP_PX`, centred on `centreX`, moves the
 * content with it, thumb and pointer together.
 */
export async function expectScrollbarGrips(thumb: Locator, scroller: Locator, centreX: number): Promise<void> {
  const mouse = thumb.page().mouse;
  for (const x of [centreX - GRIP_PX / 2 + 1, centreX - 1, centreX + GRIP_PX / 2 - 1]) {
    // Two frames: the thumb follows a scroll on the next one, and is read where it stands.
    await scroller.evaluate((el) => new Promise<void>((done) => {
      el.scrollTop = 0;
      requestAnimationFrame(() => requestAnimationFrame(() => done()));
    }));
    const before = (await thumb.boundingBox())!;
    const y = before.y + before.height / 2;
    await mouse.move(x, y);
    await mouse.down();
    await mouse.move(x + 3, y + 10, { steps: 3 });
    await mouse.move(x + 3, y + 20, { steps: 3 });
    const moved = async () => (await thumb.boundingBox())!.y - before.y;
    await expect.poll(moved, { message: `the thumb taken at ${x} follows the pointer` }).toBeGreaterThan(18);
    expect(await moved(), "and does not run ahead of it").toBeLessThan(22);
    await mouse.up();
    const rest = await scroller.evaluate((el) => el.scrollTop);
    expect(rest, "the content moved").toBeGreaterThan(0);
    await mouse.move(x, y + 5);
    expect(await scroller.evaluate((el) => el.scrollTop), "released, it stays").toBe(rest);
  }
}

/** Each watched element stands, from the first frame it is drawn in, where it stays. `allowed` counts tolerated moves. */
export function expectFinalFirstFrame(timeline: Timeline, keys: string[], allowed = 0): void {
  for (const key of keys) {
    const places = presentSamples(timeline, key).map((s) => `${Math.round(s.x)}+${Math.round(s.w)}`);
    expect(places.length, `${key} was drawn`).toBeGreaterThan(0);
    const steps = places.filter((p, i) => i === 0 || p !== places[i - 1]);
    expect(steps.length - 1, `${key} moves from its first frame on: ${steps.join(" then ")}`).toBeLessThanOrEqual(allowed);
  }
}
