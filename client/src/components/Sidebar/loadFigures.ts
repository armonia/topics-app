/**
 * THE FIGURES OF THE USER BAR, WORDED ONCE.
 *
 * The card at the foot of the column shows four things: the memory Topics
 * holds, the processor it uses, how smooth its window is, and how loaded the
 * whole Mac is. Reported on 18/12: a bare «1.9 GB 12%» and a coloured dot did
 * not say what they were, and the dot measured the Mac while the digits beside
 * it measured Topics. Every figure therefore carries a sentence that names its
 * subject, and this module is the only place that writes those sentences: the
 * card and the menu's «Performance and agents» tail read them from here, so
 * the two cannot word the same number differently.
 *
 * Pure functions over the published load (`state/systemLoad`) and the frame
 * history (`lib/fpsMonitor`), with the translator passed in: unit tested
 * without React.
 */
import type { SystemLoad } from '../../state/systemLoad';
import type { FpsSample } from '../../lib/fpsMonitor';
import { formatMemoryMB } from '../../lib/formatMemory';
import { busyTone, machineMemPct, type BusyTone } from '../../lib/machineBusy';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** One figure as the card shows it: the short text and the sentence behind it. */
export interface Figure {
  text: string;
  /** Tooltip and accessible name: what the number is, with the number. */
  label: string;
}

export function memoryFigure(load: SystemLoad | null, tr: Translate): Figure | null {
  if (load?.totalMB == null) return null;
  const text = formatMemoryMB(load.totalMB, { partial: load.partial });
  const value = formatMemoryMB(load.totalMB);
  return { text, label: tr(load.partial ? 'userBar.memoryPartial' : 'userBar.memory', { value }) };
}

/**
 * The processor Topics uses. The scale is the WHOLE Mac, every core: the shell
 * divides its per-core reading by the core count (`usePerfMetrics`) and the
 * server normalises its own the same way (`fleet-summary`), so 100% is every
 * core busy, not one.
 */
export function cpuFigure(load: SystemLoad | null, tr: Translate): Figure | null {
  if (load?.totalCpu == null) return null;
  const text = `${Math.round(load.totalCpu)}%`;
  return { text, label: tr('userBar.cpu', { value: text }) };
}

/**
 * FRAME RATE THRESHOLDS. WebKit paces `requestAnimationFrame` at 60 on the
 * Mac's displays, so 60 is "nothing dropped". Under 50 one frame in six is
 * lost, which a scroll or a typing echo already shows as a stutter: amber.
 * Under 30 half the frames are gone, the window visibly lags: red, and the
 * sentence says so.
 */
export const FPS_AMBER_BELOW = 50;
export const FPS_RED_BELOW = 30;
/** Samples drawn by the sparkline. At the monitor's resting cadence (a 0.4 s
 *  burst every ~4.4 s) this is the last minute and a half or so; with the
 *  performance level open (1 Hz) it is the last half minute. */
export const FPS_SPARK_SAMPLES = 24;

export type FpsTone = 'ok' | 'slow' | 'lagging';

export function fpsTone(fps: number): FpsTone {
  if (fps < FPS_RED_BELOW) return 'lagging';
  if (fps < FPS_AMBER_BELOW) return 'slow';
  return 'ok';
}

export interface FpsFigure extends Figure {
  fps: number;
  min: number;
  tone: FpsTone;
  /** The values the sparkline draws, oldest first. */
  samples: number[];
}

function spanText(ms: number, tr: Translate): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 90 ? tr('userBar.spanSeconds', { n: s }) : tr('userBar.spanMinutes', { n: Math.round(s / 60) });
}

/** `null` until the first sample lands: no frame rate is better than a fake 0. */
export function fpsFigure(history: readonly FpsSample[], tr: Translate): FpsFigure | null {
  const recent = history.slice(-FPS_SPARK_SAMPLES);
  const last = recent[recent.length - 1];
  if (!last) return null;
  const samples = recent.map((s) => s.fps);
  const min = Math.min(...samples);
  // The tone follows the WORST recent frame rate, not the last one: a hitch
  // ten seconds ago is the thing the colour exists to keep in sight.
  const tone = fpsTone(min);
  const label = recent.length > 1
    ? tr('userBar.fps', { fps: last.fps, min, span: spanText(last.t - recent[0]!.t, tr) })
    : tr('userBar.fpsNow', { fps: last.fps });
  return { text: String(last.fps), label, fps: last.fps, min, tone, samples };
}

export interface MacFigure {
  tone: BusyTone;
  pct: number | null;
  /** Which axis set the number: the larger of the two shares. */
  axis: 'cpu' | 'ram' | null;
  label: string;
}

/**
 * HOW LOADED THE WHOLE MAC IS, named as such. Same number and tone as every
 * other load surface (`lib/machineBusy`); what this adds is the axis that set
 * it, and the alarm in words when there is one: the mark pulses amber when the
 * connection is down or the data carries a notice, and a pulse nobody can
 * read was half of the «the yellow dot is not clear» report.
 */
export function macFigure(load: SystemLoad | null, tr: Translate, alarm: string | null): MacFigure {
  const cpu = load?.machineCpuPct ?? null;
  const ram = machineMemPct({ machineMemPct: load?.machineMemPct ?? null });
  const pct = load?.misurato ? Math.round(load.livello * 100) : null;
  const tone = busyTone(pct);
  const axis: MacFigure['axis'] = pct == null ? null
    : cpu == null ? (ram == null ? null : 'ram')
    : ram == null ? 'cpu'
    : (cpu >= ram ? 'cpu' : 'ram');
  const head = tone === 'unknown' || pct == null
    ? tr('userBar.mac.unknown')
    : tr(`userBar.mac.${tone}`, {
        pct: `${pct}%`,
        axis: tr(axis === 'ram' ? 'userBar.mac.axisRam' : 'userBar.mac.axisCpu'),
      });
  const lines = [head];
  if (tone !== 'unknown') lines.push(tr('userBar.mac.scale'));
  if (alarm) lines.unshift(alarm);
  return { tone, pct, axis, label: lines.join('\n') };
}
