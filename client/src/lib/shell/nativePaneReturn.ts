/**
 * A browser page that comes back on screen is woken and resized (NATIVERETURN-01).
 *
 * THE REPORT (macOS desktop, 31/12): after switching tabs the page stays black until the window is resized. It did
 * not reproduce on a probe driving real WKWebViews with the shell's own sequence: a page hidden for minutes is
 * suspended and drops its surfaces, and came back by itself within a second. A machine deep in swap can take much
 * longer, so this repeats, on the visible page, the one gesture known to cure it: a real size change and back.
 * The shell's own one-point bounce cannot stand in for it, because it runs while the view is still hidden.
 *
 * ONE RETURN: an evaluation wakes the page and measures how long it takes to answer. The resize goes out when it
 * answers, or at `UNANSWERED_MS` without an answer; an answer that arrives later gets its own, and a page still
 * silent at `SILENT_MS` one more. Never more than `MAX_RESIZES`. The answer is waited for up to `ANSWER_LIMIT_MS`:
 * the page that wakes slowest is the one the report is about.
 *
 * ONE LINE IN THE SERVER LOG for a return that was slow, or that the person followed with a resize of their own:
 * the next report has numbers to read. No address and no title of any page.
 */

/** Points taken off the height, and for how long: a fixed element at the bottom moves by these few points. */
export const RETURN_SHRINK_PT = 4;
export const RETURN_SHRINK_MS = 50;
/** The first resize does not wait longer than this for the page to answer. */
export const UNANSWERED_MS = 400;
/** A page that has said nothing by now gets one more resize. */
export const SILENT_MS = 2_500;
export const MAX_RESIZES = 3;
/** A page that answers within this still gets its resize. */
export const ANSWER_LIMIT_MS = 60_000;
/** The window looked away from for less than this drops nothing: a glance at another app moves no page. */
export const GLANCE_MS = 10_000;
/** An answer slower than this is written down. */
export const SLOW_ANSWER_MS = 700;
/** A resize by the person within this of the return is written down. */
export const WATCH_MS = 10_000;
/** Changes of the slot this early are the layout settling, not a hand. */
const SETTLE_MS = 700;
/** A slot that moves less than this has not been resized. */
const RESIZE_PT = 8;

interface Size { width: number; height: number }

export interface NativePaneReturnPort {
  /** `yes`: on screen at its place. `covered`: there, under a still or paused. `no`: parked, hidden or gone. */
  state(): 'yes' | 'covered' | 'no';
  /** The smallest evaluation in the page: resolves when the page has answered. */
  wake(): Promise<unknown>;
  /** The size of the layout slot, to tell a resize by the person. */
  slot(): Size | null;
  /** The view a few points shorter than its place. */
  shrink(): void;
  /** The view back at its place. Must be a no-op for a view that is parked or covered. */
  restore(): void;
  trace(fields: Record<string, unknown>): void;
}

export interface NativePaneReturn {
  /** The page is back: its tab is shown. */
  shown(): void;
  /** Its window is looked at again. */
  regained(): void;
  /** The page left: hidden, or its window no longer looked at. */
  away(): void;
  /** A still or a pause came off the page: a return it had postponed runs now. */
  uncovered(): void;
  /** The layout measured the slot again. */
  slotSize(size: Size): void;
}

interface Episode {
  at: number;
  awayMs: number;
  slot: Size | null;
  answerMs: number | null;
  resizes: number;
  resizedByHand: boolean;
  timers: ReturnType<typeof setTimeout>[];
}

export function createNativePaneReturn(port: () => NativePaneReturnPort, now: () => number = () => Date.now()): NativePaneReturn {
  let awaySince: number | null = null;
  let postponed = false;
  let episode: Episode | null = null;
  let shrunk = false;
  let again = false;
  // A return the window left halfway: it runs again however short the absence.
  let cut = false;

  const finish = () => {
    const e = episode;
    if (!e) return;
    episode = null;
    again = false;
    for (const t of e.timers) clearTimeout(t);
    const waitedMs = e.answerMs ?? now() - e.at;
    if (waitedMs <= SLOW_ANSWER_MS && !e.resizedByHand) return;
    port().trace({
      answerMs: e.answerMs,
      waitedMs,
      awayMin: Math.round(e.awayMs / 6_000) / 10,
      resizes: e.resizes,
      resizedByHand: e.resizedByHand,
    });
  };

  const resize = (e: Episode) => {
    if (episode !== e || e.resizes >= MAX_RESIZES || port().state() !== 'yes') return;
    // The same short rect twice is one change: the second waits for the view to be back.
    if (shrunk) { again = true; return; }
    shrunk = true;
    e.resizes += 1;
    port().shrink();
    // Not one of the episode's timers: a view must never be left short, and `restore` guards itself.
    setTimeout(() => {
      shrunk = false;
      port().restore();
      if (!again) return;
      again = false;
      setTimeout(() => { if (episode) resize(episode); }, RETURN_SHRINK_MS);
    }, RETURN_SHRINK_MS);
  };

  const shown = () => {
    const state = port().state();
    if (state !== 'yes') {
      postponed = state === 'covered';
      return;
    }
    postponed = false;
    cut = false;
    finish();
    const e: Episode = {
      at: now(),
      awayMs: awaySince === null ? 0 : now() - awaySince,
      slot: port().slot(),
      answerMs: null,
      resizes: 0,
      resizedByHand: false,
      timers: [],
    };
    awaySince = null;
    episode = e;
    e.timers.push(
      setTimeout(() => { if (e.resizes === 0) resize(e); }, UNANSWERED_MS),
      setTimeout(() => { if (e.answerMs === null) resize(e); }, SILENT_MS),
      setTimeout(() => { if (episode === e && e.answerMs !== null) finish(); }, WATCH_MS),
      setTimeout(() => { if (episode === e) finish(); }, ANSWER_LIMIT_MS),
    );
    void port().wake().then(
      () => {
        if (episode !== e) return;
        e.answerMs = now() - e.at;
        resize(e);
        if (e.answerMs >= WATCH_MS) finish();
      },
      () => { /* no view to answer: the timers have it */ },
    );
  };

  return {
    shown,
    regained() {
      if (awaySince === null) return;
      if (!cut && now() - awaySince < GLANCE_MS) {
        if (port().state() !== 'no') awaySince = null;
        return;
      }
      shown();
    },
    away() {
      awaySince ??= now();
      postponed = false;
      cut ||= episode !== null;
      finish();
    },
    uncovered() {
      if (postponed) shown();
    },
    slotSize(size) {
      const e = episode;
      if (!e) return;
      if (!e.slot || now() - e.at <= SETTLE_MS) { e.slot = size; return; }
      if (Math.abs(size.width - e.slot.width) < RESIZE_PT && Math.abs(size.height - e.slot.height) < RESIZE_PT) return;
      e.resizedByHand = true;
      finish();
    },
  };
}
