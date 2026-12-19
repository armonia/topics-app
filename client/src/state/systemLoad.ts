/**
 * HOW LOADED THE MACHINE IS, PUBLISHED ONCE AND READ ANYWHERE.
 *
 * Two surfaces ask the same question now: the dot next to "Topics", which is
 * always on screen, and the "Topics" menu, which spells the numbers out when
 * you open it. Letting each one mount the metric hooks would be the obvious
 * thing and it is the wrong thing, for a reason that is not "one fetch too
 * many": `computeTopicsFootprint` carries an EMA across calls, keyed on the
 * sample timestamp. A second caller in the same frame consumes the same sample
 * a second time and the smoothing stops being smoothing.
 *
 * So there is ONE owner. The dot polls, because it is the surface that is
 * always mounted, and publishes here; everybody else subscribes. A reader that
 * mounts before the first sample gets `null`, which is the honest answer and
 * not a zero.
 */
import { useSyncExternalStore } from 'react';

export interface SystemLoad {
  /** 0 to 1, as `livelloCarico` computes it. */
  livello: number;
  /** False when nothing at all could be measured: the dot is drawn anyway, and
   *  says so in words rather than pretending to be calm. */
  misurato: boolean;
  /** Megabytes Topics holds in total, or null where they cannot be measured. */
  totalMB: number | null;
  /** Percent of the machine, or null where it cannot be measured. */
  totalCpu: number | null;
  /** The whole Mac's CPU share, 0-100, or null where it is not measured. With
   *  `machineMemPct` it tells which of the two axes set the level above, the
   *  axis the card's Mac mark names («72% (RAM)»). */
  machineCpuPct: number | null;
  /** The whole Mac's memory in use, 0-100, or null. */
  machineMemPct: number | null;
  /** Frames per second in this window. Not part of the level: it measures this
   *  window, not the machine, and drops for reasons unrelated to load. */
  fps: number;
  /** True when one of the two halves of the figure is missing, which is what
   *  the leading "~" says on screen. */
  partial: boolean;
}

let corrente: SystemLoad | null = null;
const subscribers = new Set<() => void>();

/** Called by the single owner on every new sample. */
export function publishLoad(c: SystemLoad): void {
  // Identical samples are not republished: the perf poll fires every five
  // seconds and an idle machine produces the same numbers, which would be one
  // re-render per subscriber per tick for no change on screen.
  if (corrente
    && corrente.livello === c.livello
    && corrente.totalMB === c.totalMB
    && corrente.totalCpu === c.totalCpu
    && corrente.fps === c.fps
    && corrente.machineCpuPct === c.machineCpuPct
    && corrente.machineMemPct === c.machineMemPct
    && corrente.partial === c.partial
    && corrente.misurato === c.misurato) return;
  corrente = c;
  for (const fn of subscribers) fn();
}

function subscribe(fn: () => void): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

function snapshot(): SystemLoad | null {
  return corrente;
}

/** The last published load, or null until the first sample lands. */
export function useLoad(): SystemLoad | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
