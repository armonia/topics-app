import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Slider } from '../primitives/Slider';

/**
 * AN AMOUNT TO LEAVE FREE, chosen beside what is free now: the reserved part is
 * hatched, the line that ends it is dragged, a dot marks the present. Whether
 * the choice would stop things today is seen before it is made.
 */
export function FloorBar({ value, now, min, max, label, valueText, nowText, onChange }: {
  value: number;
  /** What is free at this moment; null when it could not be read. */
  now: number | null;
  min: number;
  max: number;
  /** Accessible name of the line. */
  label: string;
  valueText: string;
  nowText: ReactNode;
  onChange: (value: number) => void;
}) {
  const at = (n: number) => `${Math.min(100, Math.max(0, (n / max) * 100))}%`;
  const short = now !== null && value >= now;
  return (
    <div className="relative">
      <div className="relative h-5 text-compact tabular-nums text-app-text-secondary">
        {now !== null && (
          <span data-testid="floor-now" className="absolute top-0 -translate-x-1/2 whitespace-nowrap" style={{ left: `clamp(4rem, ${at(now)}, calc(100% - 4rem))` }}>{nowText}</span>
        )}
      </div>
      <div className="relative h-7 rounded-md bg-app-inset">
        <span aria-hidden="true" className="absolute inset-y-0 left-0 rounded-l-md bg-[repeating-linear-gradient(135deg,var(--border)_0_--spacing(0.25),transparent_--spacing(0.25)_--spacing(1.5))]" style={{ width: at(value) }} />
        {now !== null && (
          <span
            aria-hidden="true" data-short={short || undefined}
            className={clsx('absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full', short ? 'bg-amber-500' : 'bg-app-text-tertiary')}
            style={{ left: `clamp(0.5rem, ${at(now)}, calc(100% - 0.5rem))` }}
          />
        )}
        <span aria-hidden="true" className="absolute -bottom-1 -top-1 w-1 -translate-x-1/2 rounded-full bg-primary" style={{ left: at(value) }} />
        <Slider bare value={value} min={0} max={max} label={label} valueText={valueText} onChange={(n) => onChange(Math.max(min, n))} className="absolute! inset-0 h-full! rounded-md focus-visible:ring-2 focus-visible:ring-primary/60" />
      </div>
    </div>
  );
}
