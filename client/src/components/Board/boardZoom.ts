/**
 * THE BOARD'S ZOOM: five stops in one order, from the whole board to the whole
 * card. The first two are pictures of the board (a square per card), the last
 * three are how much of each card the columns draw (`BoardDensity`, unchanged).
 * Pure, so the moves between stops are tested without a DOM (boardZoom.test.ts).
 */
import { BOARD_DENSITIES, boardStorageKey, parseBoardDensity, type BoardDensity } from './boardGeometry';

/** The stops that draw the board as project tiles, with no column. */
export const BOARD_OVERVIEWS = ['projects', 'versions'] as const;
export type BoardOverviewLevel = (typeof BOARD_OVERVIEWS)[number];

export const BOARD_ZOOMS = [...BOARD_OVERVIEWS, ...BOARD_DENSITIES] as const;
export type BoardZoom = (typeof BOARD_ZOOMS)[number];

export function isOverview(zoom: BoardZoom): zoom is BoardOverviewLevel {
  return zoom === 'projects' || zoom === 'versions';
}

/** The stops of one board: a board of a single project has no «Projects». */
export function zoomLevels(hasProjects: boolean): BoardZoom[] {
  return BOARD_ZOOMS.filter((z) => hasProjects || z !== 'projects');
}

export interface ZoomState {
  /** null = the board draws its cards, at the board's own density. */
  overview: BoardOverviewLevel | null;
  /** The project opened in place, inside an overview. */
  open: string | null;
  /** How the opened project is drawn: its versions, or its cards at a density. */
  openLevel: 'versions' | BoardDensity;
}

/** The stop the slider sits on: the opened project's own while one is open. */
export function zoomOf(state: ZoomState, density: BoardDensity): BoardZoom {
  if (state.overview === null) return density;
  return state.open === null ? state.overview : state.openLevel;
}

/** What a move asks for: the next state, and the density the whole board takes with it, when it takes one. */
export interface ZoomMove { state: ZoomState; density?: BoardDensity }

/** Goes to a stop. With a project open the stop is that project's; «Projects» closes it. */
export function zoomTo(state: ZoomState, target: BoardZoom): ZoomMove {
  if (state.overview !== null && state.open !== null) {
    if (target === 'projects') return { state: { ...state, overview: 'projects', open: null } };
    return { state: { ...state, openLevel: target } };
  }
  if (isOverview(target)) return { state: { ...state, overview: target, open: null } };
  return { state: { ...state, overview: null, open: null }, density: target };
}

/** Opens one project in place, on its cards. */
export function openInPlace(state: ZoomState, projectId: string, density: BoardDensity): ZoomState {
  return { overview: state.overview ?? 'projects', open: projectId, openLevel: density };
}

/** One stop up or down the board's own list; null at the end of it. */
export function adjacentZoom(at: BoardZoom, step: 1 | -1, levels: readonly BoardZoom[]): BoardZoom | null {
  return levels[levels.indexOf(at) + step] ?? null;
}

/** One step back out: the opened project closes where it was opened from, otherwise the stop before. Null = nowhere to go. */
export function zoomOut(state: ZoomState, density: BoardDensity, levels: readonly BoardZoom[]): ZoomMove | null {
  if (state.overview !== null && state.open !== null) return { state: { ...state, open: null } };
  const back = adjacentZoom(zoomOf(state, density), -1, levels);
  return back && zoomTo(state, back);
}

/** The cell under a horizontal position: `edges` are the right edges of the cells, in order. Past an end it rests on that end. */
export function cellAt(x: number, edges: readonly number[]): number {
  const at = edges.findIndex((edge) => x < edge);
  return at === -1 ? Math.max(0, edges.length - 1) : at;
}

/** Where the overview (or `cards`) is kept, and the density a project last opened at; both per board. */
export const BOARD_ZOOM_STORAGE_KEY = 'topics.board.zoom';
export const BOARD_ZOOM_OPEN_STORAGE_KEY = 'topics.board.zoomOpen';

/** A stored value this board cannot draw reads as the cards, the board people already know. */
export function parseOverview(raw: string | null | undefined, hasProjects: boolean): BoardOverviewLevel | null {
  if (raw === 'versions' || (raw === 'projects' && hasProjects)) return raw;
  return null;
}

export function readOverview(boardId: string, hasProjects: boolean): BoardOverviewLevel | null {
  try { return parseOverview(localStorage.getItem(boardStorageKey(BOARD_ZOOM_STORAGE_KEY, boardId)), hasProjects); }
  catch { return null; }
}

/** The density a project opens at: the last one used there, titles the first time. */
export function readOpenDensity(boardId: string): BoardDensity {
  try { return parseBoardDensity(localStorage.getItem(boardStorageKey(BOARD_ZOOM_OPEN_STORAGE_KEY, boardId))) ?? 'title'; }
  catch { return 'title'; }
}
