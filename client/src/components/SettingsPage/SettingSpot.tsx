import type { ReactNode } from 'react';
import { usePageRows } from '../Shared/rowLook';

/** A setting that is not a row: its address and the light a search turns on. */
export function SettingSpot({ id, children, className = '' }: { id: string; children: ReactNode; className?: string }) {
  const lit = usePageRows()?.lit === id;
  return (
    <div
      id={`setting-${id}`} data-setting={id} data-lit={lit || undefined}
      className={`rounded-lg transition-colors duration-slow ${lit ? 'bg-primary/10' : ''} ${className}`}
    >
      {children}
    </div>
  );
}
