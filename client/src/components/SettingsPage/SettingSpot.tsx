import type { ReactNode } from 'react';
import { usePageRows } from '../Shared/rowLook';

/**
 * A setting that is not a row: its address and the light a search turns on. The
 * light has a border of its own (a ring, so nothing moves): flush with the text it
 * cut the titles. `flush` is a spot inside a card, which has its padding.
 */
export function SettingSpot({ id, children, flush, className = '' }: { id: string; children: ReactNode; flush?: boolean; className?: string }) {
  const lit = usePageRows()?.lit === id;
  return (
    <div
      id={`setting-${id}`} data-setting={id} data-lit={lit || undefined}
      className={`transition-[background-color,box-shadow] duration-slow ${flush ? '' : 'rounded-lg ring-8'} ${lit ? 'bg-primary/10 ring-primary/10' : 'ring-transparent'} ${className}`}
    >
      {children}
    </div>
  );
}
