/**
 * The zoom of one board: the stop it is on, the project opened in place, and
 * the ways to move (slider, keys, pinch). The moves are `boardZoom.ts`; the
 * cards travel through `useZoomFlight`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { boardStorageKey, writeBoardPreference, type BoardDensity } from './boardGeometry';
import {
  BOARD_ZOOM_OPEN_STORAGE_KEY, BOARD_ZOOM_STORAGE_KEY, adjacentZoom, openInPlace, readOpenDensity, readOverview, zoomLevels, zoomOf, zoomOut, zoomTo,
  type BoardOverviewLevel, type BoardZoom, type ZoomMove, type ZoomState,
} from './boardZoom';
import { MOTION } from '../../lib/motion';
import { useZoomFlight } from './useZoomFlight';

export interface BoardZoomControl {
  levels: BoardZoom[];
  /** The stop the slider sits on. */
  at: BoardZoom;
  go: (to: BoardZoom, anchor?: string | null) => void;
}

const read = (boardId: string, hasProjects: boolean): ZoomState => ({ overview: readOverview(boardId, hasProjects), open: null, openLevel: readOpenDensity(boardId) });

export function useBoardZoom({ boardId, hasProjects, enabled, view, density, setDensity, rowRef, blocked, inHand }: {
  boardId: string;
  /** The board shows more than one project. */
  hasProjects: boolean;
  /** The view has columns (kanban, list) and is on the page. */
  enabled: boolean;
  /** Names the view, so a change of view is not taken for a change of stop. */
  view: string;
  density: BoardDensity;
  setDensity: (next: BoardDensity) => void;
  rowRef: RefObject<HTMLElement | null>;
  /** A panel is open beside the columns: Escape is its own. */
  blocked: boolean;
  /** A card is being dragged: nothing moves under it. */
  inHand: boolean;
}) {
  const [held, setHeld] = useState(() => ({ boardId, hasProjects, zoom: read(boardId, hasProjects) }));
  let { zoom } = held;
  if (held.boardId !== boardId || held.hasProjects !== hasProjects) {
    zoom = read(boardId, hasProjects);
    setHeld({ boardId, hasProjects, zoom });
  }
  const levels = useMemo(() => zoomLevels(hasProjects), [hasProjects]);
  const at = zoomOf(zoom, density);
  const overview: BoardOverviewLevel | null = enabled ? zoom.overview : null;
  const open = overview ? zoom.open : null;
  const flight = useZoomFlight(rowRef, enabled ? `${view}:${overview}:${open}:${at}` : view);
  const { capture } = flight;

  const apply = useCallback((move: ZoomMove, anchor: string | null) => {
    capture(anchor);
    setHeld({ boardId, hasProjects, zoom: move.state });
    writeBoardPreference(boardStorageKey(BOARD_ZOOM_STORAGE_KEY, boardId), move.state.overview ?? 'cards');
    if (move.density) setDensity(move.density);
    else if (move.state.open !== null && move.state.openLevel !== 'versions') writeBoardPreference(boardStorageKey(BOARD_ZOOM_OPEN_STORAGE_KEY, boardId), move.state.openLevel);
  }, [capture, boardId, hasProjects, setDensity]);

  const go = useCallback((to: BoardZoom, anchor?: string | null) => {
    if (to !== at) apply(zoomTo(zoom, to), anchor ?? zoom.open);
  }, [apply, at, zoom]);
  const openProject = useCallback((id: string) => { if (zoom.open !== id) apply({ state: openInPlace(zoom, id, readOpenDensity(boardId)) }, id); }, [apply, zoom, boardId]);
  const closeProject = useCallback(() => { if (zoom.open !== null) apply({ state: { ...zoom, open: null } }, zoom.open); }, [apply, zoom]);
  const back = useCallback(() => {
    const move = zoomOut(zoom, density, levels);
    if (move) apply(move, zoom.open);
    return move !== null;
  }, [apply, zoom, density, levels]);

  const step = useCallback((by: 1 | -1, anchor: string | null = null) => {
    const next = adjacentZoom(at, by, levels);
    if (next) go(next, anchor);
    return next !== null;
  }, [at, go, levels]);
  useZoomKeys(rowRef, enabled && !inHand, step, blocked ? null : back);
  useZoomPinch(rowRef, enabled && !inHand ? view : null, step);

  return {
    overview, open, busy: flight.busy, fold: flight.fold, openProject, closeProject,
    /** How the opened project is drawn; null while none is. */
    openLevel: open === null ? null : zoom.openLevel,
    /** How much of each card is drawn where cards are drawn. */
    cardDensity: open !== null && zoom.openLevel !== 'versions' ? zoom.openLevel : density,
    control: { levels, at, go } satisfies BoardZoomControl,
  };
}

type Step = (by: 1 | -1, anchor?: string | null) => boolean;

const typing = (el: Element | null) => !!el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');

/**
 * `+` and `-` move one stop, Escape goes one step back out. Only for a board
 * with the focus in it, or under the pointer when the focus is nowhere, and
 * never from a field, a menu or a dialog.
 */
function useZoomKeys(rowRef: RefObject<HTMLElement | null>, on: boolean, step: Step, back: (() => boolean) | null): void {
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      const by = e.key === '+' || e.key === '=' ? 1 : e.key === '-' ? -1 : 0;
      if ((!by && e.key !== 'Escape') || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const board = rowRef.current?.closest('[data-testid="kanban-board"]');
      const target = e.target instanceof Element ? e.target : null;
      const here = !!board && (board.contains(target) || (target === document.body && board.matches(':hover')));
      if (!here || typing(target) || target?.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return;
      if (by ? step(by) : back?.()) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rowRef, on, step, back]);
}

/** Safari's own pinch events, which no other engine has. */
interface GestureEvent extends UIEvent { scale: number; clientX: number; clientY: number }

/** The pinch has to travel this much to count, and a pause this long starts another one. */
const PINCH_TRAVEL = 24;
const PINCH_PAUSE = 180;
/** And never before the cards have landed: a slow frame in the middle of a pinch is not a pause of the hand. */
const PINCH_REST = MOTION.slow + PINCH_PAUSE;

/**
 * One stop per pinch on the trackpad, on the project under the pointer. Chrome
 * and Firefox send it as a wheel with Ctrl; WebKit as `gesture*` events.
 */
function useZoomPinch(rowRef: RefObject<HTMLElement | null>, view: string | null, step: Step): void {
  const latest = useRef(step);
  useEffect(() => { latest.current = step; }, [step]);
  useEffect(() => {
    const area = rowRef.current?.parentElement;
    if (!area || view === null) return;
    let travel = 0, last = 0, moved = -PINCH_REST, spent = false;
    const move = (by: 1 | -1, x: number, y: number) => {
      spent = true;
      moved = performance.now();
      const under = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-zoom-group]');
      latest.current(by, under?.dataset.zoomGroup ?? null);
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.timeStamp - last > PINCH_PAUSE && e.timeStamp - moved > PINCH_REST) { travel = 0; spent = false; }
      last = e.timeStamp;
      travel -= e.deltaY;
      if (!spent && Math.abs(travel) >= PINCH_TRAVEL) move(travel > 0 ? 1 : -1, e.clientX, e.clientY);
    };
    const onStart = (e: Event) => { e.preventDefault(); spent = false; };
    const onChange = (e: Event) => {
      e.preventDefault();
      const g = e as GestureEvent;
      if (!spent && (g.scale > 1.2 || g.scale < 0.84)) move(g.scale > 1 ? 1 : -1, g.clientX, g.clientY);
    };
    area.addEventListener('wheel', onWheel, { passive: false });
    area.addEventListener('gesturestart', onStart, { passive: false });
    area.addEventListener('gesturechange', onChange, { passive: false });
    return () => {
      area.removeEventListener('wheel', onWheel);
      area.removeEventListener('gesturestart', onStart);
      area.removeEventListener('gesturechange', onChange);
    };
  }, [rowRef, view]);
}
