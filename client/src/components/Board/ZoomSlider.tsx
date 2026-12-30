/**
 * THE BOARD'S ZOOM, as a slider whose every stop is a whole cell with its name:
 * press the word, drag across the words, or use the keys. One target per stop,
 * 28px tall (44 under a finger) and as wide as its name plus the margin, so
 * there is no dot to aim at. In a narrow board it takes a row of its own, one
 * equal cell per stop.
 */
import '../../lib/i18n-board-words';
import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { cellAt, type BoardZoom } from './boardZoom';
import type { BoardZoomControl } from './useBoardZoom';

export function ZoomSlider({ levels, at, go, fill = false }: BoardZoomControl & {
  /** Takes the whole row, one equal cell per stop (the phone). */
  fill?: boolean;
}) {
  const tr = useT();
  const root = useRef<HTMLDivElement>(null);
  const cells = useRef<(HTMLSpanElement | null)[]>([]);
  // The stop under the pointer during a drag: `at` comes from the last render, and a drag fires several moves before the next one.
  const dragged = useRef<BoardZoom | null>(null);
  const index = levels.indexOf(at);
  const [mark, setMark] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    const measure = () => {
      const cell = cells.current[index];
      if (cell) setMark((m) => (m?.left === cell.offsetLeft && m.width === cell.offsetWidth ? m : { left: cell.offsetLeft, width: cell.offsetWidth }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [index, levels, fill]);

  const pick = (to: BoardZoom | undefined) => { if (to && to !== (dragged.current ?? at)) go(to); };
  const under = (x: number) => levels[cellAt(x, cells.current.slice(0, levels.length).map((c) => c?.getBoundingClientRect().right ?? 0))];
  return (
    <div
      ref={root} role="slider" tabIndex={0} data-testid="board-density" data-zoom={at}
      aria-label={tr('board.zoom.label')} aria-valuemin={0} aria-valuemax={levels.length - 1} aria-valuenow={index}
      aria-valuetext={tr(`board.zoom.${at}`)}
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const to = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? index + 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? index - 1
          : e.key === 'Home' ? 0 : e.key === 'End' ? levels.length - 1 : null;
        if (to === null) return;
        e.preventDefault();
        pick(levels[to]);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const to = under(e.clientX);
        pick(to);
        dragged.current = to ?? at;
      }}
      onPointerMove={(e) => {
        if (dragged.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const to = under(e.clientX);
        pick(to);
        dragged.current = to ?? dragged.current;
      }}
      onPointerUp={() => { dragged.current = null; }}
      onPointerCancel={() => { dragged.current = null; }}
      className={`relative flex h-7 cursor-pointer touch-none select-none items-stretch rounded-sm bg-app-inset outline-1 -outline-offset-1 outline-app-border coarse:h-11 ${fill ? 'w-full' : 'shrink-0 @max-2xl/board:w-full'}`}
    >
      {mark && (
        <span
          aria-hidden="true" style={{ width: mark.width, transform: `translateX(${mark.left}px)` }}
          className="absolute inset-y-0 left-0 rounded-sm bg-primary transition-transform duration-base ease-out motion-reduce:transition-none"
        />
      )}
      {levels.map((level, i) => (
        <span
          key={level} ref={(el) => { cells.current[i] = el; }} aria-hidden="true" data-testid={`board-density-${level}`}
          className={`relative flex items-center justify-center whitespace-nowrap rounded-sm text-compact leading-4 transition-colors duration-base motion-reduce:transition-none ${fill ? 'min-w-0 flex-1' : 'min-w-0 flex-auto px-3 @max-2xl/board:px-1'} ${i === index ? 'bg-primary font-medium text-on-primary' : 'text-app-text-secondary hover:bg-app-hover hover:text-app-text'}`}
        >{tr(`board.zoom.${level}`)}</span>
      ))}
    </div>
  );
}
