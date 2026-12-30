/**
 * THE GEOMETRY OF A CARD THAT GROWS OR SHRINKS between two stops of the board's
 * zoom: which of its two forms flies, from which rectangle to which. The DOM
 * side is `useZoomFlight.ts`; this is pure (zoomFlight.test.ts).
 */
export interface Box { left: number; top: number; width: number; height: number }

/** One form of a card on the screen: where it is, and what cuts it (its scrolling column, the board). */
export interface Spot { box: Box; clip: Box }

const right = (b: Box) => b.left + b.width;
const bottom = (b: Box) => b.top + b.height;
export const areaOf = (b: Box) => b.width * b.height;

/** Any pixel of it is inside what cuts it. */
export function onScreen({ box, clip }: Spot): boolean {
  return right(box) > clip.left && box.left < right(clip) && bottom(box) > clip.top && box.top < bottom(clip);
}

export function intersect(a: Box, b: Box): Box {
  const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
  return { left, top, width: Math.max(0, Math.min(right(a), right(b)) - left), height: Math.max(0, Math.min(bottom(a), bottom(b)) - top) };
}

/** Where a flight is after `t` of it (0 to 1, easing already applied): a change of mind starts from here. */
export function between(from: Box, to: Box, t: number): Box {
  const mix = (a: number, b: number) => a + (b - a) * t;
  return { left: mix(from.left, to.left), top: mix(from.top, to.top), width: mix(from.width, to.width), height: mix(from.height, to.height) };
}

/** A flight as the places it goes through, each at its moment (0 to 1). */
export type Path = readonly (readonly [at: number, box: Box])[];

/** Where on its path a form is after `t` of the flight. */
export function along(path: Path, t: number): Box {
  let last = path[0]!;
  for (const stop of path) {
    if (stop[0] >= t) return stop[0] === last[0] ? stop[1] : between(last[1], stop[1], (t - last[0]) / (stop[0] - last[0]));
    last = stop;
  }
  return last[1];
}

/** The side of a card's square, and where it stands in the row of «Titles»: border, padding, and the line it is centred on. */
export const SEED = 10;
const SEED_LEFT = 9;
const SEED_TOP = 10;

/** The square a card grows out of, in its own place: the one its row draws, or the same corner of a taller card. */
export function seedOf(card: Box): Box {
  return { left: card.left + SEED_LEFT, top: card.top + SEED_TOP, width: SEED, height: SEED };
}

/**
 * WHEN THE CARDS CHANGE CONTAINER (tiles of projects to columns of states) their
 * ways cross, so nothing with words on it travels: the square does, alone, and
 * the card opens out of it once it is home; going back it closes in place first.
 * These are the moments the travel begins and ends.
 */
export type Hop = 'open' | 'close' | 'level';
export const HOP_TRAVEL: Record<Hop, readonly [from: number, to: number]> = { open: [0, 0.62], close: [0.3, 0.86], level: [0, 0.8] };

/** The path of a square in a hop: it waits, travels, and is there. */
export function hopPath(hop: Hop, from: Box, to: Box): Path {
  const [leaves, lands] = HOP_TRAVEL[hop];
  return [[0, from], ...(leaves > 0 ? [[leaves, from] as const] : []), [lands, to], ...(lands < 1 ? [[1, to] as const] : [])];
}

/**
 * The frame that shows `form` (the big one, laid out where it belongs) as if it
 * were `shown`: moved onto its corner and cut to its size. `clip` cuts it
 * further where the card is half under the head of its column.
 */
export function frameOf(form: Box, shown: Box, radius: number, clip?: Box): { transform: string; clipPath: string } {
  const seen = clip ? intersect(shown, clip) : shown;
  const inset = [
    seen.top - shown.top,
    form.width - (right(seen) - shown.left),
    form.height - (bottom(seen) - shown.top),
    seen.left - shown.left,
  ].map((n) => `${Math.round(n * 100) / 100}px`);
  return {
    transform: `translate(${shown.left - form.left}px, ${shown.top - form.top}px)`,
    clipPath: `inset(${inset.join(' ')} round ${radius}px)`,
  };
}

/** Cuts `form`, where it stands, to what is seen of it. */
export function windowOf(form: Box, seen: Box, radius: number): string {
  return frameOf(form, form, radius, seen).clipPath;
}

/** How far the page has to scroll so an anchor drawn at `now` is seen again at `was`, and the room missing at either end. */
export function anchorScroll({ was, now, scrollTop, maxScroll }: { was: number; now: number; scrollTop: number; maxScroll: number }): { scrollTop: number; above: number; below: number } {
  const want = scrollTop + now - was;
  if (want < 0) return { scrollTop: 0, above: -want, below: 0 };
  return { scrollTop: want, above: 0, below: Math.max(0, want - maxScroll) };
}
