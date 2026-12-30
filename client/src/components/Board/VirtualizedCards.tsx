import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import type { BoardTask } from '../../lib/board';
import type { BoardDensity } from './boardGeometry';
import { layoutVirtualRows, visibleVirtualIds, type VirtualRow } from '../../lib/boardVirtualWindow';
import { scrollParentOf } from '../../lib/boardVirtualViewport';
import { roomUnderBar } from '../../lib/contentUnderBar';

/** What a card not measured yet is taken for, by how much of it is drawn. The title row's is its real height (44px under a finger). */
const VIRTUAL_ROW_ESTIMATE: Record<BoardDensity, number> = { title: 30, compact: 96, full: 184 };
/** The gap between cards; the titles are a list, tighter. */
const CARD_GAP: Record<BoardDensity, number> = { title: 4, compact: 8, full: 8 };
const VIRTUAL_BUFFER = 360;
const VIRTUAL_FULL_RENDER_LIMIT = 25;

type RenderRow = VirtualRow<BoardTask>;

export function VirtualizedCards({ tasks, activeId, viewport, renderCard, density }: {
  tasks: BoardTask[];
  density: BoardDensity;
  activeId?: string | null;
  viewport: { top: number; height: number };
  renderCard: (task: BoardTask) => ReactNode;
}) {
  const estimate = VIRTUAL_ROW_ESTIMATE[density];
  // The heights belong to ONE density: another one starts from its own estimate, not from cards six times as tall.
  const [sizes, setSizes] = useState(() => ({ density, heights: new Map<string, number>() }));
  const heights = useMemo(() => (sizes.density === density ? sizes.heights : new Map<string, number>()), [sizes, density]);
  const list = useRef<HTMLDivElement>(null);
  // Every measurement, ahead of the committed `heights`: a card measured twice
  // before React renders is counted once.
  const measured = useRef({ density, heights: new Map<string, number>() });
  const pendingShift = useRef(0);
  // During a drag dnd-kit's autoscroll owns the scroll: a compensation under it
  // stalled the autoscroll and carried the column back up (measured in the
  // virtual-drag e2e, green without it).
  const dragging = useRef(false);
  useLayoutEffect(() => { dragging.current = activeId != null; }, [activeId]);
  const measure = useCallback((id: string, height: number, top: number) => {
    if (measured.current.density !== density) measured.current = { density, heights: new Map() };
    const known = measured.current.heights.get(id) ?? estimate;
    if (Math.abs(known - height) < 1) return;
    measured.current.heights.set(id, height);
    // A card that starts above the screen and changes height moves every card
    // fully on the screen by as much, so the scroll moves with it and what is
    // being read stays put. WebKit has no `overflow-anchor` to do it for us.
    const scroller = list.current && scrollParentOf(list.current);
    if (!dragging.current && scroller && top < scroller.getBoundingClientRect().top + scroller.clientTop + roomUnderBar(scroller)) {
      pendingShift.current += height - known;
    }
    setSizes((s) => ({ density, heights: new Map(s.density === density ? s.heights : undefined).set(id, height) }));
  }, [density, estimate]);
  useLayoutEffect(() => {
    const shift = pendingShift.current;
    const scroller = list.current && scrollParentOf(list.current);
    if (!shift || !scroller) return;
    pendingShift.current = 0;
    scroller.scrollBy({ top: shift, behavior: 'instant' });
  }, [heights]);

  const { rows, totalHeight } = layoutVirtualRows(tasks, heights, estimate, CARD_GAP[density]);
  const visibleIds = tasks.length <= VIRTUAL_FULL_RENDER_LIMIT
    ? new Set(rows.map((row) => row.item.id))
    : visibleVirtualIds(rows, viewport.top, Math.max(viewport.height, estimate), VIRTUAL_BUFFER, activeId);

  return (
    <div ref={list} data-board-virtual-list style={{ position: 'relative', height: totalHeight }}>
      {rows.map((row) => visibleIds.has(row.item.id) ? (
        <VirtualCardRow key={row.item.id} row={row} measure={measure}>
          {renderCard(row.item)}
        </VirtualCardRow>
      ) : (
        <SortablePlaceholder key={row.item.id} row={row} />
      ))}
    </div>
  );
}

function VirtualCardRow({ row, measure, children }: { row: RenderRow; measure: (id: string, height: number, top: number) => void; children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  // In the layout phase: a new set of rows is measured, and laid out again, before anything is painted.
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const report = () => {
      const rect = node.getBoundingClientRect();
      // Zero is a row not on the page: one leaving the window is observed once
      // more after React has removed it, and a hidden board measures all of
      // them at zero. Recorded, that zero collapsed the row and the
      // compensation scrolled the column by the card's height, row after row,
      // up to the top (the virtual-drag e2e: 8 runs in 8 ended at scrollTop 0
      // or hundreds of px off).
      if (rect.height === 0) return;
      measure(row.item.id, rect.height, rect.top);
    };
    const observer = new ResizeObserver(report);
    observer.observe(node);
    report();
    return () => observer.disconnect();
  }, [measure, row.item.id]);
  return <div ref={element} style={{ position: 'absolute', top: row.top, left: 0, right: 0 }}>{children}</div>;
}

function SortablePlaceholder({ row }: { row: RenderRow }) {
  const { setNodeRef, transform, transition } = useSortable({ id: row.item.id });
  const translated = transform
    ? `translate3d(${transform.x}px, ${transform.y}px, 0) scaleX(${transform.scaleX}) scaleY(${transform.scaleY})`
    : undefined;
  return (
    <div
      ref={setNodeRef}
      data-sortable-placeholder
      data-zoom-slot={row.item.id}
      aria-hidden="true"
      style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height, transform: translated, transition, pointerEvents: 'none' }}
    />
  );
}
