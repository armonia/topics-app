/**
 * A row of chips that never cuts one in half: the ones that do not fit WHOLE are
 * behind a last button that says how many they are, and opens them in the same
 * order. The widths are read once per chip and label, before the first paint.
 */
import '../../lib/i18n-board-words';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Menu } from '../Shared/Menu';
import { fittingItems } from './fittingItems';

/** The gap of the row, and what its button takes at most («More 12» and its arrow). */
const GAP = 4;
const MORE = 88;

export interface FittingItem {
  key: string;
  /** Changes with whatever changes its width: the words and the number. */
  says: string;
  /** A filter that is on: behind the button, the button says so. */
  on?: boolean;
  node: ReactNode;
}

export function FittingRow({ items, chip, chipOn, chipOff, label }: { items: readonly FittingItem[]; chip: string; chipOn: string; chipOff: string; label: string }) {
  const tr = useT();
  const row = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [room, setRoom] = useState(Infinity);
  const [known, setKnown] = useState<ReadonlyMap<string, number>>(() => new Map());
  const idOf = (item: FittingItem) => `${item.key} ${item.says}`;
  const says = items.map(idOf).join('|');
  const measured = items.every((item) => known.has(idOf(item)));
  const fit = measured ? fittingItems(items.map((item) => known.get(idOf(item))!), room, MORE, GAP) : items.length;
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const read = () => {
      setRoom(el.clientWidth);
      const fresh = [...el.querySelectorAll<HTMLElement>('[data-fits]')].filter((n) => n.offsetWidth > 0).map((n) => [n.dataset.fits!, n.offsetWidth] as const);
      setKnown((was) => (fresh.every(([id, w]) => was.get(id) === w) ? was : new Map([...was, ...fresh])));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [says]);
  const folded = items.slice(fit);
  const lit = folded.some((item) => item.on);
  return (
    <div ref={row} className="flex min-w-0 flex-1 items-center overflow-hidden" style={{ gap: GAP }}>
      {items.slice(0, fit).map((item) => <span key={item.key} data-fits={idOf(item)} className="flex shrink-0">{item.node}</span>)}
      {folded.length > 0 && <>
        <button
          ref={button} type="button" data-testid="board-filters-more" aria-haspopup="dialog" aria-expanded={open} title={label}
          onClick={() => setOpen((v) => !v)} className={`${chip} ${lit ? chipOn : chipOff}`}
        >{tr('board.filters.more', { n: folded.length })}<ChevronDown className="h-3 w-3 opacity-60" aria-hidden="true" /></button>
        <Menu open={open} anchorRef={button} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={label} testId="board-filters-more-panel">
          <div className="flex flex-wrap items-center gap-1.5 p-3">{folded.map((item) => <span key={item.key} className="flex">{item.node}</span>)}</div>
        </Menu>
      </>}
    </div>
  );
}
