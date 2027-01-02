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
 * A SLOT THAT MOVES AFTERWARDS needs no resize of ours: `setBounds` has already sent the view its new size. It must
 * not end the return either: a page still silent then would answer and get nothing.
 *
 * A VIEW SHOWN BEFORE IT HAS A PLACE (a remount adopts a live view and shows it before its slot is measured) runs its
 * return at the first measure.
 *
 * ONE LINE IN THE SERVER LOG for a return that was slow, or whose slot changed size after it. `movedPt` says by
 * how much; `resizedByHand` only when it also came back to where it was, the gesture that cures a black page: a
 * layout that settles changes and stays. No address and no title of any page.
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
/** A change of the slot within this of the return is written down: time to see the page black, and for the gesture. */
export const WATCH_MS = 15_000;
/** A slot back at a size it left within this was moved by a hand. */
const BACK_MS = 5_000;
/** Changes of the slot this early are not written down. A size held for this long is one a hand can go back to. */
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
  /** When the slot took the size it has. */
  slotAt: number;
  /** The sizes the slot held and left, and how far it went from each. */
  left: (Size & { at: number; far: number })[];
  movedPt: number;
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
    if (waitedMs <= SLOW_ANSWER_MS && !e.movedPt) return;
    port().trace({
      answerMs: e.answerMs,
      waitedMs,
      awayMin: Math.round(e.awayMs / 6_000) / 10,
      resizes: e.resizes,
      movedPt: e.movedPt,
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
    postponed = state !== 'yes';
    if (postponed) return;
    cut = false;
    finish();
    const at = now();
    const e: Episode = {
      at,
      awayMs: awaySince === null ? 0 : at - awaySince,
      slot: port().slot(),
      slotAt: at,
      left: [],
      movedPt: 0,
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
      if (!e) {
        if (postponed) shown();
        return;
      }
      const t = now();
      if (e.slot && t - e.at > SETTLE_MS) {
        if (t - e.slotAt >= SETTLE_MS) e.left.push({ ...e.slot, at: t, far: 0 });
        for (const l of e.left) {
          const d = Math.round(Math.max(Math.abs(size.width - l.width), Math.abs(size.height - l.height)));
          l.far = Math.max(l.far, d);
          if (l.far < RESIZE_PT) continue;
          e.movedPt = Math.max(e.movedPt, l.far);
          // A hand does not land on the exact point it left.
          if (d <= l.far / 4 && t - l.at <= BACK_MS) e.resizedByHand = true;
        }
      }
      e.slot = size;
      e.slotAt = t;
    },
  };
}
