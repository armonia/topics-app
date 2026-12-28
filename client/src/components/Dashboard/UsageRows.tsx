/**
 * The rows of the Usage page (USAGE-40), shaped like the consumption tree's:
 * a chevron, a glyph, the name, a thin bar and the figure. A row opens in
 * place; its lines hang from one rail and never open further.
 */
import type { ReactNode } from 'react';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { FOCUS_RING } from '../../ui/shell/pressable';

/** Name, note, bar, figure, inside `@container/who`. Where the list is narrow the note goes under the name. */
export const WHO_GRID = 'grid grid-cols-[minmax(0,1fr)_auto_132px_44px] items-center gap-x-3 pl-2 pr-3 @max-2xl/who:grid-cols-[minmax(0,1fr)_132px_44px] @max-md/who:grid-cols-[minmax(0,1fr)_64px_42px] @max-md/who:gap-x-2.5';
const ROW = 'min-h-7.5 w-full border-t border-app-border-subtle text-left text-compact tabular-nums @max-lg:min-h-11 coarse:min-h-11';
export const QUIET = 'text-app-text-secondary';

export function MeterBar({ pct, tone = 'use', mark = null }: { pct: number; tone?: 'use' | 'hot' | 'part'; mark?: number | null }) {
  const ink = tone === 'hot' ? 'bg-amber-500 dark:bg-amber-400' : tone === 'part' ? 'bg-app-text-faint/60' : 'bg-primary';
  return (
    <span aria-hidden="true" className="relative block h-1.5 rounded-full bg-black/10 dark:bg-white/15">
      <span className={`absolute inset-y-0 left-0 rounded-full ${ink}`} style={{ width: `${Math.max(pct > 0 ? 2 : 0, Math.min(100, pct))}%` }} />
      {mark !== null && <span className="absolute -top-0.75 h-3 w-0.5 -translate-x-1/2 rounded-[1px] bg-app-text ring-1 ring-surface" style={{ left: `${Math.min(100, mark)}%` }} />}
    </span>
  );
}

export function Chevron({ open }: { open: boolean | null }) {
  return <ChevronRight size={12} aria-hidden="true" className={`mr-0.5 flex-none text-app-text-muted ${open === null ? 'invisible' : open ? 'rotate-90' : ''}`} />;
}

export function OpenRow({ grid, open, onToggle, testId, dataKey, children }: { grid: string; open: boolean; onToggle: () => void; testId: string; dataKey: string; children: ReactNode }) {
  return (
    <button type="button" data-testid={testId} data-key={dataKey} aria-expanded={open} onClick={onToggle}
      className={`${grid} ${ROW} ${FOCUS_RING} ${open ? 'bg-app-hover/60' : ''} hover:bg-app-hover`}>
      {children}
    </button>
  );
}

/** One line of an open row. With `onOpen` it leads somewhere. */
export function PartRow({ icon: Icon, name, pct, width, onOpen }: { icon: LucideIcon; name: string; pct: string; width: number; onOpen?: () => void }) {
  const inside = (
    <>
      <span className="flex min-w-0 items-center gap-1.75 self-stretch">
        <Rail />
        <Icon size={13} aria-hidden="true" className="flex-none text-app-text-muted" />
        <span className={`truncate ${onOpen ? 'group-hover/part:underline' : ''}`} data-cut-hint>{name}</span>
      </span>
      <span className="@max-2xl/who:hidden" />
      <MeterBar pct={width} tone="part" />
      <span className={`text-right ${QUIET}`}>{pct}</span>
    </>
  );
  const look = `${WHO_GRID} ${ROW} bg-app-hover/60`;
  return onOpen
    ? <button type="button" data-testid="usage-part" className={`${look} ${FOCUS_RING} group/part hover:bg-app-hover`} onClick={onOpen}>{inside}</button>
    : <div data-testid="usage-part" className={look}>{inside}</div>;
}

/** The line that ties an open row to what is inside it. */
export function Rail() {
  return <span aria-hidden="true" className="ml-1.5 mr-1.5 w-px flex-none self-stretch bg-app-border-light" />;
}

/** The facts under an open row's lines. */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <div data-testid="usage-facts" className={`flex border-t border-app-border-subtle bg-app-hover/60 pl-2 pr-3 text-mini tabular-nums ${QUIET}`}>
      <Rail />
      <div className="flex min-h-7.5 flex-wrap items-center gap-x-3.5 gap-y-1 py-1.5 pl-6">{children}</div>
    </div>
  );
}

export function Name({ children, icon: Icon, open, quiet = false, note, noteAt, warn = false }: { children: ReactNode; icon?: LucideIcon; open: boolean | null; quiet?: boolean; note?: string | null; noteAt?: 'accounts' | 'who'; warn?: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-1.75">
      <Chevron open={open} />
      {Icon && <Icon size={13} aria-hidden="true" className="flex-none text-app-text-muted" />}
      <span className={`min-w-0 ${note ? 'py-1' : ''}`}>
        <span className={`block truncate ${quiet ? QUIET : ''}`} data-cut-hint>{children}</span>
        {note && <span className={`hidden text-mini ${noteAt === 'who' ? '@max-2xl/who:block' : '@max-xl:block'} ${warn ? WARNING_TEXT : `truncate ${QUIET}`}`}>{note}</span>}
      </span>
    </span>
  );
}
