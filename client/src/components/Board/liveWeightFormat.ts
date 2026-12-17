/**
 * How the live weight of a card is written (`LiveWeight.tsx`): two digits for the
 * memory under 10 GB, a decimal for a quiet CPU, and a CPU never measured left out.
 */
import type { CardLiveWeightRow } from '../../../../shared/board';

/** `0,41 GB` under 10 GB, `12 GB` above: two digits are what the eye compares. */
export function fmtGB(gb: number, locale: string): string {
  const digits = gb < 10 ? 2 : 0;
  return `${gb.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })} GB`;
}

/** A percent of the machine; under one it keeps one decimal so a quiet card is not "0%". */
export function fmtPct(pct: number, locale: string): string {
  const digits = pct < 1 ? 1 : 0;
  return `${pct.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}

export function fmtBps(bps: number, locale: string): string {
  const mb = bps / 1e6;
  if (mb >= 1) return `${mb.toLocaleString(locale, { maximumFractionDigits: 1 })} MB/s`;
  return `${(bps / 1e3).toLocaleString(locale, { maximumFractionDigits: 0 })} kB/s`;
}

/** The one line a row shows: memory, then CPU when measured. */
export function liveWeightLine(row: Pick<CardLiveWeightRow, 'memGB' | 'cpuPct'>, locale: string): string {
  return row.cpuPct == null ? fmtGB(row.memGB, locale) : `${fmtGB(row.memGB, locale)} · ${fmtPct(row.cpuPct, locale)}`;
}
