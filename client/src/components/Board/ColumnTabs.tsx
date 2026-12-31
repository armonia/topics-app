/**
 * On a phone a column is a whole slide, and the others are out of sight: this
 * row names them all with their numbers. A tap goes to one, and the marked one
 * follows the scroll. It stands in the head that stays still over the columns
 * (`BoardZoomHead`), so it is there with a project open too.
 */
import '../../lib/i18n-board-words';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { prefersReducedMotion } from '../../lib/reducedMotion';
import { STATUS_CHIP } from '../../lib/statusVisual';
import { PressArea } from '../../ui/primitives/Bare';
import { nearestSlide } from './boardGeometry';

export interface ColumnTab { id: string; label: string; count: number; /** One of its cards waits for the person. */ waiting: boolean }

const slideOf = (row: HTMLElement, id: string) => row.querySelector<HTMLElement>(`:scope > [data-testid="kanban-column-${CSS.escape(id)}"]`);

export function ColumnTabs({ tabs, rowOf, rowKey }: {
  tabs: readonly ColumnTab[];
  /** The row of columns on screen: the board's, or the open project's. Stable. */
  rowOf: () => HTMLElement | null;
  /** Changes when that row is another one. */
  rowKey: string;
}) {
  const tr = useT();
  const nav = useRef<HTMLElement>(null);
  const ids = tabs.map((t) => t.id).join('\n');
  const [at, setAt] = useState<string | null>(null);
  useEffect(() => {
    const row = rowOf();
    if (!row) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const slides = ids.split('\n').flatMap((id) => { const r = slideOf(row, id)?.getBoundingClientRect(); return r ? [{ id, left: r.left, width: r.width }] : []; });
      setAt(nearestSlide(slides, row.getBoundingClientRect()));
    };
    const soon = () => { frame ||= requestAnimationFrame(read); };
    soon();
    row.addEventListener('scroll', soon, { passive: true });
    const resized = new ResizeObserver(soon);
    resized.observe(row);
    return () => { cancelAnimationFrame(frame); row.removeEventListener('scroll', soon); resized.disconnect(); };
  }, [rowOf, rowKey, ids]);
  // With Done or CI on, the names can be wider than the phone: the marked one stays in sight.
  useEffect(() => {
    const bar = nav.current, tab = at === null ? null : bar?.querySelector<HTMLElement>(`[data-column="${CSS.escape(at)}"]`);
    if (bar && tab) bar.scrollTo({ left: tab.offsetLeft - (bar.clientWidth - tab.offsetWidth) / 2, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
  }, [at]);
  const go = (id: string) => {
    const row = rowOf(), slide = row && slideOf(row, id);
    if (!row || !slide) return;
    const r = row.getBoundingClientRect(), s = slide.getBoundingClientRect();
    row.scrollBy({ left: s.left + s.width / 2 - (r.left + r.width / 2), behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
  };
  return (
    <nav ref={nav} data-testid="board-column-tabs" aria-label={tr('board.columns.jump')} className="scrollbar-none relative flex w-full overflow-x-auto">
      {tabs.map((t) => (
        <PressArea
          key={t.id} data-column={t.id} data-testid={`board-column-tab-${t.id}`} aria-current={at === t.id || undefined} onClick={() => go(t.id)}
          className={`relative flex h-11 min-w-11 flex-auto shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-1.5 text-compact leading-4 ${at === t.id ? 'font-semibold text-app-text' : 'text-app-text-secondary'}`}
        >
          {t.label}
          <span data-waiting={t.waiting || undefined} className={`rounded-xs px-1 tabular-nums ${t.waiting ? `font-semibold ${STATUS_CHIP.wait}` : 'bg-black/5 dark:bg-white/10'}`}>{t.count}</span>
          {at === t.id && <span aria-hidden="true" className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-app-text" />}
        </PressArea>
      ))}
    </nav>
  );
}
