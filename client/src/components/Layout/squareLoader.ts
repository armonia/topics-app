/**
 * THE SQUARE LOADER ENGINE: up to 48 rounded squares that slide from one shape to the
 * next; the smallest bodies use only a few. A faithful port of the approved reference bench: same
 * shapes, same movements, same easing. Nothing here knows about React; the
 * component lives in `StreamingIndicator`.
 *
 * COST IS THE RISK: dozens of loaders run at once. So there is ONE clock
 * (`requestAnimationFrame`) shared by every body, bodies off screen are removed
 * from it, a window nobody is looking at stops it, and bodies under 24px step at 30 fps at
 * most. `prefers-reduced-motion` draws one still frame and never joins the clock.
 *
 * The colour is not here: the canvas is filled with the element's own
 * `currentColor`, so `loaderArcClass` keeps deciding it.
 */

import { isWindowAwake, onWindowAwakeChange } from '../../state/windowAwake';

export type LoaderActivity = 'rest' | 'think' | 'search' | 'write' | 'tool' | 'sync' | 'wait' | 'done' | 'error';

const TAU = Math.PI * 2;
/** Particles in a body. */
const PARTICLES = 48;
/** Floats per particle: x, y, alpha, size. */
const STRIDE = 4;
/** Under this size a body steps at most 30 times a second. */
const SMALL_PX = 24;
const SMALL_FRAME_MS = 1000 / 30;
/** The clock is up this long before a capped body is due: room for a late timer, so the step lands on the same frame. */
const WAKE_EARLY_MS = 12;
/** A frame this close to the moment a step was taken for is that moment. */
const FRAME_LOCK_MS = 4;
/** A change of shape takes this long to settle (seconds); the next change waits for it. */
export const SETTLE_S = 1;
/** How late after its slot a frame may still count as being on it (a capped body skips frames). */
const GRID_LAG_S = 0.05;
/** Below this two distances (or a pixel edge) count as equal, so every platform's maths draws the same image. */
const TIE = 1e-9;
/** How fast a small body follows its shape: slow while changing, tight once settled. Alpha keeps the slow pace. */
const RATE_FREE = 6.5;
/** A small body crosses cells: step faster and a point lands on the next cell in one frame. */
const RATE_SMALL_CHANGE = 4;
/** A change starts from standing: the pace ramps up over this long (seconds). */
const RAMP_S = 0.3;
const RATE_SETTLED = 10;

/**
 * The squares of one shape, x y alpha size each, in a buffer written over at every frame.
 * NOTHING HERE ALLOCATES once it exists: a loader runs at 60 fps for as long as an agent
 * works, and shapes built as fresh arrays were a quarter of all the garbage of an idle page.
 */
class ShapeBuffer {
  readonly data = new Float64Array(PARTICLES * STRIDE);
  length = 0;
  /** The time the squares were computed for: bodies stepping at the same instant share them. */
  at = NaN;

  put(x: number, y: number, alpha: number, size: number): void {
    const b = this.length * STRIDE;
    this.data[b] = x;
    this.data[b + 1] = y;
    this.data[b + 2] = alpha;
    this.data[b + 3] = size;
    this.length++;
  }
}

/** Writes the squares at time `t` for a grid of `n`. Pure in (t, n), and never more than PARTICLES of them. */
type Shape = (out: ShapeBuffer, t: number, n: number) => void;
type Point = readonly [number, number];

/** An exclamation mark on the 9 grid: a bar and a dot. */
const ERROR_MARK: readonly Point[] = [[4, 0], [4, 1], [4, 2], [4, 3], [4, 4], [4, 6]]
  .map(([x, y]) => [((x - 4) / 4) * 0.92, ((y - 4) / 4) * 0.92]);

/** A low-resolution sphere: few points, tilted axis, slow turn. */
function orb(out: ShapeBuffer, t: number, count: number, beam?: number): void {
  const ct = Math.cos(0.42);
  const st = Math.sin(0.42);
  for (let i = 0; i < count; i++) {
    const y0 = 1 - (2 * (i + 0.5)) / count;
    const r = Math.sqrt(1 - y0 * y0);
    const a = i * 2.399 + t * 0.45;
    const x0 = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const x = x0 * ct - y0 * st;
    const y = x0 * st + y0 * ct;
    let al = 0.3 + (0.7 * (z + 1)) / 2;
    let sz = 0.65 + (0.45 * (z + 1)) / 2;
    if (beam !== undefined) {
      const lit = Math.max(0, 1 - Math.abs(x - beam) * 3.2) * (z > -0.2 ? 1 : 0.2);
      al = 0.14 + 0.86 * lit;
      sz = 0.6 + 0.7 * lit;
    }
    out.put(x * 0.88, y * 0.88, al, sz);
  }
}

/** How much of the width each written line takes. */
const LINE_LENGTHS = [1, 0.72, 0.92, 0.5];

/** Geometric tick: two strokes at 45 degrees, equal-step squares, drawn from the bottom left. */
const TICK: readonly Point[] = [[-0.66, 0.04], [-0.2, 0.5], [0.68, -0.38]];
const TICK_L1 = Math.hypot(TICK[1][0] - TICK[0][0], TICK[1][1] - TICK[0][1]);
const TICK_L2 = Math.hypot(TICK[2][0] - TICK[1][0], TICK[2][1] - TICK[1][1]);
const TICK_STEPS = Math.round((TICK_L1 + TICK_L2) / 0.217);

const SHAPES: Record<LoaderActivity, Shape> = {
  rest(out, t) {
    for (let y = -1; y <= 1; y++) {
      for (let x = -1; x <= 1; x++) {
        const i = (y + 1) * 3 + x + 1;
        out.put(x * 0.3, y * 0.3, 0.28 + 0.72 * Math.pow(0.5 + 0.5 * Math.sin(t * (0.9 + i * 0.13) + i * 2.1), 2), 0.95);
      }
    }
  },
  think: (out, t, n) => orb(out, t, n === 7 ? 14 : 30),
  search: (out, t, n) => orb(out, t * 0.25, n === 7 ? 16 : 34, Math.sin(t * 2.2) * 0.95),
  write(out, t, n) {
    const rows = n === 7 ? 3 : 4;
    const progress = (t * 5) % (rows * n + 4);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < n * LINE_LENGTHS[r]; c++) {
        const on = r * n + c < progress;
        out.put(((c - (n - 1) / 2) / ((n - 1) / 2)) * 0.92, (r - (rows - 1) / 2) * (n === 7 ? 0.6 : 0.46), on ? 1 : 0.1, on ? 1 : 0.8);
      }
    }
  },
  tool(out, t, n) {
    const k = n === 7 ? 6 : 9;
    for (let j = 0; j < 3; j++) {
      const c = Math.cos(j * 1.05);
      const s = Math.sin(j * 1.05);
      for (let i = 0; i < k; i++) {
        const a = t * (1.5 + j * 0.3) + i * 0.22 + j * 2;
        const x = Math.cos(a) * 0.95;
        const y = Math.sin(a) * 0.5;
        out.put(x * c - y * s, x * s + y * c, 1 - i / k, 0.9 - i * 0.05);
      }
    }
  },
  sync(out, t, n) {
    const head = (t * 0.55) % 1;
    const count = n === 7 ? 12 : 20;
    for (let i = 0; i < count; i++) {
      const u = i / count;
      const a = u * TAU;
      const d = Math.min((u - head + 1) % 1, (u - head + 0.5 + 1) % 1);
      out.put(Math.cos(a) * 0.86, Math.sin(a) * 0.86, Math.max(0.1, 1 - d * 3.4), 1);
    }
  },
  wait(out, t, n) {
    const radius = 0.72 + 0.14 * Math.sin(t * 2.2);
    const alpha = 0.55 + 0.45 * Math.sin(t * 2.2);
    const count = n === 7 ? 10 : 16;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * TAU;
      out.put(Math.cos(a) * radius, Math.sin(a) * radius, alpha, 1);
    }
  },
  /** Here `t` is the AGE of the shape, not the clock: the tick is drawn once, from its start. */
  done(out, t) {
    for (let i = 0; i <= TICK_STEPS; i++) {
      const d = ((TICK_L1 + TICK_L2) * i) / TICK_STEPS;
      const first = d <= TICK_L1;
      const q = first ? d / TICK_L1 : (d - TICK_L1) / TICK_L2;
      const A = TICK[first ? 0 : 1];
      const B = TICK[first ? 1 : 2];
      out.put(A[0] + (B[0] - A[0]) * q, A[1] + (B[1] - A[1]) * q, t * 16 > i ? 1 : 0, 1);
    }
  },
  error(out, t) {
    const shake = Math.sin(t * 22) * 0.035 * Math.max(0, 1 - (t % 3) * 2.5);
    for (let i = 0; i < ERROR_MARK.length; i++) out.put(ERROR_MARK[i][0] + shake, ERROR_MARK[i][1], 1, 1);
  },
};

/** The place of square `i` of three by three, on every whole cell of the small body. */
const cellX = (i: number): number => (i % 3) - 1;
const cellY = (i: number): number => Math.floor(i / 3) - 1;

/** A line of touching squares: at small sizes they merge into one clean stroke. */
function stroke(out: ShapeBuffer, points: readonly Point[], count: number, size: number, dx: number): void {
  for (let i = 0; i < count; i++) {
    const u = (i / (count - 1)) * (points.length - 1);
    const k = Math.min(points.length - 2, Math.floor(u));
    const q = u - k;
    out.put(points[k][0] + (points[k + 1][0] - points[k][0]) * q + dx, points[k][1] + (points[k + 1][1] - points[k][1]) * q, 1, size);
  }
}

const SMALL_TICK: readonly Point[] = [[-1, 0.02], [-0.32, 0.72], [1, -0.72]];
const SMALL_BAR: readonly Point[] = [[0, -1], [0, 0.32]];
const CORNERS: readonly Point[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

/**
 * THE SHAPES UP TO 16PX. At that size a dozen squares cannot exist: there is no room, they blur into
 * a smudge. So few large squares, always at full ink: what moves is their place and their size.
 * A 20px body keeps the fine shapes and borrows only the two signs, drawn as a thicker, denser stroke.
 */
const SMALL_SHAPES: Record<LoaderActivity, Shape> = {
  rest(out, t) {
    for (let i = 0; i < 9; i++) out.put(cellX(i), cellY(i), 1, 0.6 + 0.4 * Math.sin(t * (0.9 + i * 0.13) + i * 2.1) ** 2);
  },
  think(out, t) {
    for (let i = 0; i < 4; i++) {
      const a = t * 1.5 + (i * TAU) / 4;
      out.put(Math.cos(a) * 0.86, Math.sin(a) * 0.86, 1, 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(a)));
    }
  },
  search(out, t) {
    const beam = Math.sin(t * 2.2) * 1.15;
    for (let i = 0; i < 9; i++) out.put(cellX(i), cellY(i), 1, 0.4 + 0.6 * Math.max(0, 1 - Math.abs(cellX(i) - beam) * 1.3));
  },
  write(out, t) {
    const progress = (t * 3.2) % 11;
    for (let i = 0; i < 8; i++) out.put(cellX(i), cellY(i), 1, i < progress ? 1 : 0.4);
  },
  tool(out, t) {
    for (let i = 0; i < 3; i++) {
      const a = t * 3.6 - i * 1.05;
      out.put(Math.cos(a) * 0.92, Math.sin(a) * 0.92, 1, 1 - i * 0.28);
    }
  },
  sync(out, t) {
    for (let i = 0; i < 2; i++) {
      const a = t * 2.6 + i * Math.PI;
      out.put(Math.cos(a) * 0.9, Math.sin(a) * 0.9, 1, 1);
    }
  },
  wait(out, t) {
    const b = 0.5 + 0.5 * Math.sin(t * 2.2);
    for (let i = 0; i < 4; i++) out.put(CORNERS[i][0] * (0.62 + 0.3 * b), CORNERS[i][1] * (0.62 + 0.3 * b), 1, 0.8 + 0.2 * b);
  },
  done: (out, _t, n) => stroke(out, SMALL_TICK, n === 7 ? 16 : 9, n === 7 ? 1.1 : 0.62, 0),
  error(out, t, n) {
    const shake = Math.sin(t * 22) * 0.05 * Math.max(0, 1 - (t % 3) * 2.5);
    stroke(out, SMALL_BAR, n === 7 ? 8 : 4, n === 7 ? 1.1 : 0.62, shake);
    out.put(shake, 1, 1, n === 7 ? 1.2 : 0.66);
  },
};

/** The ways a body draws its shapes: 16px and 20px share neither shapes nor grid, a hollow body pushes them out. */
type BodyKind = 'tiny' | 'pixel' | 'hollow' | 'large';

/** One buffer per kind and shape, made the first time it is played and shared by every body of that kind. */
const BUFFERS: Record<BodyKind, Partial<Record<LoaderActivity, ShapeBuffer>>> = { tiny: {}, pixel: {}, hollow: {}, large: {} };

/** The squares of a shape at `t`. The buffer is overwritten by the next call for another `t`: read it at once. */
function shapeAt(kind: BodyKind, activity: LoaderActivity, t: number): ShapeBuffer {
  const out = (BUFFERS[kind][activity] ??= new ShapeBuffer());
  if (out.at === t) return out;
  out.at = t;
  out.length = 0;
  const small = kind === 'tiny' || (kind !== 'large' && (activity === 'done' || activity === 'error'));
  (small ? SMALL_SHAPES : SHAPES)[activity](out, t, kind === 'tiny' ? 3 : kind === 'large' ? 9 : 7);
  if (kind === 'hollow') pushToBorder(out);
  return out;
}

/** Push every point out onto the border of the square, so none lands in the centre. */
function pushToBorder(out: ShapeBuffer): void {
  const d = out.data;
  for (let b = 0; b < out.length * STRIDE; b += STRIDE) {
    const m = Math.max(Math.abs(d[b]), Math.abs(d[b + 1]));
    if (m < 1e-3) {
      d[b] = d[b + 1] = d[b + 3] = 0;
    } else {
      d[b] = (d[b] / m) * 0.92;
      d[b + 1] = (d[b + 1] / m) * 0.92;
    }
  }
}

/** The minimal canvas surface the body draws on, so a test can count calls. */
export interface LoaderContext {
  clearRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  roundRect(x: number, y: number, w: number, h: number, r: number): void;
  fill(): void;
  fillStyle: string | CanvasGradient | CanvasPattern;
  globalAlpha: number;
}

export class LoaderBody {
  private readonly pos = new Float32Array(PARTICLES * STRIDE);
  private readonly mapping = new Int16Array(PARTICLES);
  private mapLen = -1;
  private activity: LoaderActivity | null = null;
  private since = 0;
  /** On the shared grid: the earliest time (shared clock, seconds) the next change of shape may start. */
  private gate = 0;
  /** Changes start on whole seconds of the shared clock, so loaders of one chat change in the same frame. */
  private readonly onGrid: boolean;
  /** 0 right after a change of shape, 1 once settled. */
  private settled = 0;
  /** Last time this body stepped (seconds), for dt and the 30 fps cap. */
  lastStep = -1;
  readonly pixel: boolean;
  readonly grid: 7 | 9;
  /** Up to 16px: few large squares on whole device pixels. */
  readonly tiny: boolean;
  /** Pixel density the canvas was sized for. */
  readonly scale: number;

  constructor(
    readonly size: number,
    private readonly ctx: LoaderContext,
    opts: { scale?: number; hollow?: boolean; onGrid?: boolean } = {},
  ) {
    this.scale = opts.scale ?? 1;
    this.onGrid = !!opts.onGrid;
    this.pixel = size <= 20;
    this.grid = this.pixel ? 7 : 9;
    this.tiny = size <= 16;
    this.kind = this.tiny ? 'tiny' : !this.pixel ? 'large' : opts.hollow ? 'hollow' : 'pixel';
    // A new body grows out of its centre: full ink, no size.
    for (let j = 0; j < PARTICLES; j++) this.pos[j * STRIDE + 2] = 1;
  }

  /** `hollow`: particles sit on the border of the grid, the centre stays free (the tab number sits there). */
  private readonly kind: BodyKind;

  get minFrameMs(): number {
    // The cap saves work on a settled body; a change of shape gets every frame, that is what makes it fluid.
    return this.size < SMALL_PX && this.settled >= 1 ? SMALL_FRAME_MS : 0;
  }

  private target(activity: LoaderActivity, t: number): ShapeBuffer {
    // The large tick is drawn from its start: it plays on its own age.
    const own = activity === 'done' && !this.pixel;
    return shapeAt(this.kind, activity, own ? Math.max(0, t - this.since) : t);
  }

  /** Each point of a new shape takes the nearest free square: no crossings, the shape never flips. */
  private assign(raw: ShapeBuffer): void {
    const goal = raw.data;
    const free = new Set<number>();
    for (let j = 0; j < PARTICLES; j++) free.add(j);
    this.mapping.fill(-1);
    for (let i = 0; i < raw.length; i++) {
      const g = i * STRIDE;
      let best = -1;
      let bd = 1e9;
      free.forEach((j) => {
        const b = j * STRIDE;
        const d = (this.pos[b] - goal[g]) ** 2 + (this.pos[b + 1] - goal[g + 1]) ** 2 + (this.pos[b + 3] < 0.05 ? 0.5 : 0);
        // A tie (a symmetric shape) goes to the first square: a last-bit difference in the
        // platform's sin/cos must not pick another one, or the tray's frames differ by machine.
        if (d < bd - TIE) { bd = d; best = j; }
      });
      free.delete(best);
      this.mapping[best] = i;
    }
    // The squares left over never fade: each one shrinks away into its nearest neighbour.
    free.forEach((j) => {
      const b = j * STRIDE;
      let near = 0;
      let nd = 1e9;
      for (let i = 0; i < raw.length; i++) {
        const g = i * STRIDE;
        const d = (this.pos[b] - goal[g]) ** 2 + (this.pos[b + 1] - goal[g + 1]) ** 2;
        if (d < nd - TIE) { nd = d; near = i; }
      }
      this.mapping[j] = -1 - near;
    });
    this.mapLen = raw.length;
  }

  /** The shape the body is playing or moving towards; null before the first step. */
  get shape(): LoaderActivity | null {
    return this.activity;
  }

  step(activity: LoaderActivity, t: number, dt: number): void {
    // A change never cuts a change short: the next shape waits until the current one has settled.
    // Actions can arrive every 700 ms (and a rollup of several agents faster still), the change
    // takes SETTLE_S: cut short, each one restarted from standing and the body never reached a shape.
    // On the grid the wait ends on a whole second of the shared clock instead of `SETTLE_S` after this
    // body's own start: bodies born at different moments (the tab, the sidebar row, the project row)
    // would otherwise each count from their own birth and change up to a second apart.
    const due = this.onGrid ? t >= this.gate : t - this.since >= SETTLE_S;
    if (this.activity !== activity && (this.activity === null || due)) {
      // A change released by the grid (a frame or two after its slot) counts from the slot, so the next
      // one opens on the next whole second; a change on a free body counts from now. Either way the
      // body has a full SETTLE_S to settle before the next one, and the gate is a whole second.
      const slot = this.activity !== null && t - this.gate < GRID_LAG_S ? this.gate : t;
      this.gate = Math.ceil((slot + SETTLE_S) / SETTLE_S) * SETTLE_S;
      this.activity = activity;
      this.since = this.onGrid ? slot : t;
      this.mapLen = -1;
    }
    activity = this.activity ?? activity;
    const raw = this.target(activity, t);
    if (this.mapLen !== raw.length) this.assign(raw);
    const age = t - this.since;
    this.settled = Math.min(1, age / SETTLE_S);
    const ramp = Math.min(1, age / RAMP_S);
    const pace = this.pixel ? RATE_SMALL_CHANGE + (RATE_SETTLED - RATE_SMALL_CHANGE) * this.settled ** 4 : RATE_FREE;
    const posRate = 1 - Math.exp(-dt * pace * ramp * ramp);
    const alphaRate = 1 - Math.exp(-dt * RATE_SMALL_CHANGE);
    for (let j = 0; j < PARTICLES; j++) {
      const b = j * STRIDE;
      const i = this.mapping[j];
      const leaving = i < 0;
      const g = (leaving ? -1 - i : i) * STRIDE;
      for (let k = 0; k < STRIDE; k++) {
        const goal = leaving && k === 2 ? this.pos[b + k] : leaving && k === 3 ? 0 : raw.data[g + k];
        this.pos[b + k] += (goal - this.pos[b + k]) * (k === 2 ? alphaRate : posRate);
      }
    }
  }

  /** Jump straight to the shape of `activity` (the reduced-motion still frame). */
  snap(activity: LoaderActivity, t: number): void {
    // A still frame is not a change of shape: nothing to wait for.
    if (this.activity !== activity) { this.activity = activity; this.mapLen = -1; }
    this.step(activity, t, 0);
    // Past the ramp, or a body that has just changed shape would not move at all.
    this.since = t - SETTLE_S;
    this.gate = -Infinity;
    this.step(activity, t, 10);
    this.settled = 1;
  }

  /** What the tiniest bodies last painted: x y side light of each square, whole numbers. */
  private readonly painted = new Int16Array(PARTICLES * STRIDE);
  private ink = '';
  private stale = false;

  /**
   * Is the image of this step another one than the last painted? The tiniest bodies sit on whole
   * device pixels, so most of their steps move nothing, and painting them again still repaints a layer
   * of the window. Compared with the last CHANGED image, so small changes cannot add up unseen.
   */
  changed(ink: string): boolean {
    if (!this.tiny || ink !== this.ink) this.stale = true;
    this.ink = ink;
    if (!this.tiny) return true;
    const { pos, painted } = this;
    const W = this.size * this.scale;
    const base = Math.round(W * 0.27);
    const R = W / 2 - base / 2;
    for (let j = 0; j < PARTICLES; j++) {
      const b = j * STRIDE;
      let q = Math.round(base * pos[b + 3]);
      if (pos[b + 2] < 0.02 || q < 1) q = 0;
      const x = q && Math.round(W / 2 + pos[b] * R - q / 2 + TIE);
      const y = q && Math.round(W / 2 + pos[b + 1] * R - q / 2 + TIE);
      const light = q && Math.round(255 * Math.sqrt(Math.min(1, pos[b + 2])));
      if (painted[b] === x && painted[b + 1] === y && painted[b + 2] === light && painted[b + 3] === q) continue;
      this.stale = true;
      painted[b] = x;
      painted[b + 1] = y;
      painted[b + 2] = light;
      painted[b + 3] = q;
    }
    return this.stale;
  }

  /** Draws the image `changed` found new; false when the canvas already shows it. */
  paint(): boolean {
    if (!this.stale) return false;
    this.stale = false;
    this.draw(this.ink);
    return true;
  }

  draw(color: string): void {
    const c = this.ctx;
    const W = this.size * this.scale;
    c.clearRect(0, 0, W, W);
    c.fillStyle = color;
    const pos = this.pos;
    // The tiniest bodies sit on whole device pixels: an edge between two pixels reads as a smudge there.
    const tiny = this.tiny;
    const base = tiny ? Math.round(W * 0.27) : this.pixel ? (W / this.grid) * 0.74 : (W / 9) * 0.58;
    const R = this.pixel ? W / 2 - base / 2 : W * 0.4;
    for (let j = 0; j < PARTICLES; j++) {
      const b = j * STRIDE;
      const q = tiny ? Math.round(base * pos[b + 3]) : base * pos[b + 3];
      if (pos[b + 2] < 0.02 || q < (tiny ? 1 : 0.25)) continue;
      // A fine body reads too faint at its true light.
      c.globalAlpha = this.pixel ? Math.sqrt(Math.min(1, pos[b + 2])) : Math.min(1, pos[b + 2]);
      const x = W / 2 + pos[b] * R - q / 2;
      const y = W / 2 + pos[b + 1] * R - q / 2;
      c.beginPath();
      c.roundRect(tiny ? Math.round(x + TIE) : x, tiny ? Math.round(y + TIE) : y, q, q, q * 0.28);
      c.fill();
    }
    c.globalAlpha = 1;
  }
}

/** What the clock needs from a body's owner. */
export interface ClockClient {
  body: LoaderBody;
  activity: () => LoaderActivity;
  color: () => string;
}

export interface ClockEnv {
  raf: (cb: (ms: number) => void) => number;
  cancel: (id: number) => void;
  hidden: () => boolean;
  /** A timer (called with the time, on the clock of the frames) and its undo, to sleep between two steps of capped bodies. Without it every frame is asked for. */
  later?: (cb: (now: number) => void, ms: number) => () => void;
}

/** Counters a test (and the dev tools) read. */
interface ClockStats { frames: number; draws: number; paints: number; }

/** Half a second of movement: long enough for its dots to be there. */
const STILL_STEPS = 10;
const STILL_DT = 0.05;

/** Half a second of movement: long enough for its dots to be there. */
const STILL_STEPS = 10;
const STILL_DT = 0.05;

/**
 * ONE clock for every loader. It runs only while at least one client is
 * registered and the window is visible; a hidden window cancels the pending
 * frame, so there are no draws at all until it comes back.
 */
export function createLoaderClock(env: ClockEnv) {
  const clients = new Set<ClockClient>();
  const stats: ClockStats = { frames: 0, draws: 0, paints: 0 };
  let id = 0;
  /** Set while the clock sleeps between two steps. */
  let stopSleep: (() => void) | null = null;
  /** When the capped bodies last stepped: they share one slot, or bodies out of phase would keep every frame busy. */
  let slot = -Infinity;
  let onSlot = false;
  /** Some body wants the next frame whatever it shows. */
  let everyFrame = false;
  /** Bodies stepped while asleep whose new image waits for the frame. */
  let unseen = 0;
  /** The step being played. Fields and not arguments, so `play` is one function for the life of the clock. */
  const now = { ms: 0, t: 0, dt: 0 };

  /** Steps one body if it is due, without drawing it. */
  const step = (cl: ClockClient): void => {
    const b = cl.body;
    if (b.minFrameMs && b.lastStep >= 0 && !onSlot) return;
    const own = b.lastStep >= 0 ? Math.min(0.05, (now.ms - b.lastStep) / 1000) : now.dt;
    b.lastStep = now.ms;
    b.step(cl.activity(), now.t, own);
    stats.draws++;
    if (b.changed(cl.color())) unseen++;
    if (!b.minFrameMs) everyFrame = true;
  };

  const paint = (cl: ClockClient): void => { if (cl.body.paint()) stats.paints++; };

  const advance = (ms: number, due: boolean): void => {
    const t = ms / 1000;
    now.dt = Math.min(0.05, t - now.t || 0.016);
    now.t = t;
    now.ms = ms;
    onSlot = due;
    if (due) slot = ms;
    everyFrame = false;
    clients.forEach(step);
  };

  /**
   * A frame asked for is a frame the engine lays out and composites, drawn or not. With only capped
   * bodies the clock sleeps through the ones it would skip, and takes the next step before asking:
   * a step that changes no image asks for nothing.
   */
  const next = (ms: number): void => {
    const wait = slot + SMALL_FRAME_MS - WAKE_EARLY_MS - ms;
    if (everyFrame || !env.later) id = env.raf(loop);
    else stopSleep = env.later(doze, Math.max(0, wait));
  };

  const doze = (time: number): void => {
    stopSleep = null;
    if (id || clients.size === 0 || env.hidden()) return;
    // Long past it (the computer slept) there is one step to take, not a night of them.
    const at = Math.max(slot + SMALL_FRAME_MS, time);
    advance(at, true);
    if (unseen > 0 || everyFrame) id = env.raf(loop);
    else next(time);
  };

  /** One frame for a mark born while nothing moves: with none drawn, a row at work beside another app looked idle. */
  const drawStill = (cl: ClockClient): void => {
    for (let i = 0; i < STILL_STEPS; i++) cl.body.step(cl.activity(), i * STILL_DT, STILL_DT);
    cl.body.draw(cl.color());
    stats.draws++;
  };

  /** One frame for a mark born while nothing moves: with none drawn, a row at work beside another app looked idle. */
  const drawStill = (cl: ClockClient): void => {
    for (let i = 0; i < STILL_STEPS; i++) cl.body.step(cl.activity(), i * STILL_DT, STILL_DT);
    cl.body.draw(cl.color());
    stats.draws++;
  };

  const loop = (ms: number): void => {
    id = 0;
    if (clients.size === 0 || env.hidden()) return;
    stats.frames++;
    // The step taken asleep was for this frame: the slot follows the display, or the two would drift apart.
    if (unseen > 0 && Math.abs(ms - slot) < FRAME_LOCK_MS) slot = ms;
    if (unseen === 0 || everyFrame) advance(ms, ms - slot >= SMALL_FRAME_MS - 2);
    clients.forEach(paint);
    unseen = 0;
    next(ms);
  };

  /** Drops the pending frame or timer. */
  const rest = (): void => {
    if (id) { env.cancel(id); id = 0; }
    stopSleep?.();
    stopSleep = null;
  };

  const wake = (): void => {
    if (id || clients.size === 0 || env.hidden()) return;
    // A body added while the clock sleeps starts on the next frame, and the time goes on.
    if (stopSleep) rest();
    else now.t = 0;
    id = env.raf(loop);
  };

  return {
    stats,
    add(cl: ClockClient): void { cl.body.lastStep = -1; clients.add(cl); if (env.hidden()) drawStill(cl); else wake(); },
    remove(cl: ClockClient): void {
      clients.delete(cl);
      if (clients.size === 0) rest();
    },
    /** Call on `visibilitychange`: stops on hidden, restarts on visible. */
    visibilityChanged(): void {
      if (env.hidden()) rest(); else wake();
    },
    size: () => clients.size,
  };
}

let shared: ReturnType<typeof createLoaderClock> | null = null;

/** The app's clock, created on first use in a browser. */
export function sharedLoaderClock(): ReturnType<typeof createLoaderClock> {
  if (!shared) {
    shared = createLoaderClock({
      raf: (cb) => requestAnimationFrame(cb),
      cancel: (n) => cancelAnimationFrame(n),
      later: (cb, ms) => { const timer = setTimeout(() => cb(performance.now()), ms); return () => clearTimeout(timer); },
      // Not `document.hidden`: with the app behind another one it is false, and we would draw for nobody.
      hidden: () => !isWindowAwake(),
    });
    onWindowAwakeChange(() => shared?.visibilityChanged());
  }
  return shared;
}
