import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Slider } from '../primitives/Slider';

export interface ThresholdRow {
  id: string;
  label: string;
  /** Percent used; null when it could not be read. */
  value: number | null;
  say: string;
  /** This row's own limit, drawn as a tick. */
  mark: number | null;
  /** At or over its own limit. */
  over?: boolean;
  /** The row's own control. */
  trailing: ReactNode;
}

const COLUMNS = 'grid grid-cols-[minmax(0,1fr)_--spacing(12)_--spacing(30)] items-center gap-x-3 @2xl:grid-cols-[--spacing(36)_minmax(0,1fr)_--spacing(12)_--spacing(34)] @2xl:gap-x-4';

/**
 * A LIMIT CHOSEN ON TOP OF WHAT IT LIMITS: one bar per thing measured, and one
 * line across all of them that can be dragged. Who would be over it is seen
 * before the number is chosen, not after.
 */
export function ThresholdBar({ rows, value, min, max, step = 1, onChange, label, flag }: {
  rows: ThresholdRow[];
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  /** Accessible name of the line. */
  label: string;
  /** What the line says of itself. */
  flag: string;
}) {
  const at = (n: number) => `${Math.min(100, Math.max(0, (n / max) * 100))}%`;
  return (
    <div className="relative px-3.5 pb-3 pt-2">
      {/* The line lives in the bars' own column, so it lands on them whatever the width of the page.
          Where the words sit above the bars it would cross them: there each bar carries its own piece. */}
      <div aria-hidden="true" className={clsx(COLUMNS, 'pointer-events-none absolute inset-x-3.5 bottom-3 top-2 @max-2xl:hidden')}>
        <span className="relative col-span-full h-full @2xl:col-span-1 @2xl:col-start-2">
          <span data-testid="threshold-line" className="absolute bottom-0 top-6 w-0.5 -translate-x-1/2 bg-primary" style={{ left: at(value) }} />
        </span>
      </div>
      <div className={COLUMNS}>
        <div className="relative col-span-full h-8 @2xl:col-span-1 @2xl:col-start-2 coarse:h-11">
          <span
            className="pointer-events-none absolute top-0 z-10 flex h-6 -translate-x-1/2 items-center whitespace-nowrap rounded-md bg-primary px-2 text-mini font-medium tabular-nums text-white"
            style={{ left: `clamp(2.75rem, ${at(value)}, calc(100% - 2.75rem))` }}
          >
            {flag}
          </span>
          {/* The whole band takes the drag: the flag is what is seen, the slider what is held. */}
          <Slider bare value={value} min={0} max={max} step={step} label={label} valueText={flag} onChange={(n) => onChange(Math.max(min, n))} className="absolute inset-0 h-full! rounded-md focus-visible:ring-2 focus-visible:ring-primary/60" />
        </div>
      </div>
      {rows.map((r) => (
        <div key={r.id} data-testid="threshold-row" data-row={r.id} data-over={r.over || undefined} className={clsx(COLUMNS, 'min-h-8 gap-y-1 py-1 text-compact text-app-text')}>
          <span className="order-1 min-w-0 truncate" title={r.label}>{r.label}</span>
          <span className="relative order-4 col-span-full h-1.5 rounded-full bg-black/[0.08] @2xl:order-2 @2xl:col-span-1 dark:bg-white/[0.1]">
            {r.value !== null && <i className={clsx('block h-full rounded-full', r.over ? 'bg-amber-500' : 'bg-app-text-tertiary')} style={{ width: at(r.value) }} />}
            <span aria-hidden="true" data-testid="threshold-piece" className="absolute -bottom-1 -top-1 w-0.5 -translate-x-1/2 bg-primary @2xl:hidden" style={{ left: at(value) }} />
            {r.mark !== null && <span className="absolute -bottom-1 -top-1 w-0.5 rounded-full bg-app-text" style={{ left: at(r.mark) }} />}
          </span>
          <span className="order-2 text-right font-medium tabular-nums @2xl:order-3">{r.say}</span>
          <span className="order-3 flex justify-end @2xl:order-4">{r.trailing}</span>
        </div>
      ))}
    </div>
  );
}
