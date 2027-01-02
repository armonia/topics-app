/**
 * A LOADER THAT RUNS FOR AN HOUR LEAVES NO GARBAGE BEHIND. Each frame used to
 * build its shapes as fresh arrays (plus a Map and its string keys), at 60 fps
 * for as long as an agent works: a quarter of everything an idle page allocated.
 *
 * The heap is read, not the code: after a warm-up and a full collection, the
 * objects born in a few frames are counted. A collection in the middle could only
 * lower the count, so a red here is always real.
 *
 * @covers IDLE-01
 */
import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import { createLoaderClock, LoaderBody, type LoaderActivity, type LoaderContext } from "./squareLoader";

const ALL: LoaderActivity[] = ["rest", "think", "search", "write", "tool", "sync", "wait", "done", "error"];
const FRAMES = 20;
/** What a frame must not create. Plain objects are left out: `heapStats` makes its own. */
const KINDS = ["Array", "Map", "Set", "Function", "string", "ArrayIterator", "Float64Array"];

const blank: LoaderContext = {
  clearRect: () => {}, beginPath: () => {}, roundRect: () => {}, fill: () => {}, fillStyle: "", globalAlpha: 1,
};

const born = (): number => {
  const { objectTypeCounts } = heapStats();
  return KINDS.reduce((sum, kind) => sum + (objectTypeCounts[kind] ?? 0), 0);
};

test("a settled loader allocates nothing per frame, whatever its size and shape", () => {
  let pending: ((ms: number) => void) | null = null;
  const clock = createLoaderClock({ raf: (cb) => { pending = cb; return 1; }, cancel: () => { pending = null; }, hidden: () => false });
  for (const size of [12, 16, 20, 32]) {
    for (const hollow of [false, true]) {
      for (const activity of ALL) clock.add({ body: new LoaderBody(size, blank, { scale: 2, hollow }), activity: () => activity, color: () => "red" });
    }
  }
  let ms = 1000;
  const play = (frames: number): void => {
    for (let i = 0; i < frames; i++) { ms += 17; pending?.(ms); }
  };
  // Past the first frame of every shape (its buffer) and past the settle.
  play(120);
  Bun.gc(true);
  born();
  const before = born();
  const draws = clock.stats.draws;
  play(FRAMES);
  const created = born() - before;
  expect(clock.stats.draws - draws).toBeGreaterThan(FRAMES);
  // Less than one object per frame for all 72 bodies together (it was hundreds).
  expect(created).toBeLessThan(FRAMES);
});
