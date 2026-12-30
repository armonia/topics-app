/**
 * What the two overviews of the board draw: a square per card, the versions of a
 * project, and where each tile sits. Pure (overviewModel.test.ts).
 */
import type { BoardTask } from '../../lib/board';
import { taskWaitsOnPerson } from './boardLanes';
import { laneProjectOf } from './boardGrouping';
import { PROJECT_TILE_MIN, PROJECT_TILES_MAX, TILE_GAP, VERSION_TILE_MIN } from './boardGeometry';
import type { Goal } from './goals';

/** What a square says: it waits for you, an agent is on it now, it is still, or it is closed. */
export type CardTone = 'wait' | 'working' | 'idle' | 'done';
type Toned = Pick<BoardTask, 'status' | 'archived' | 'dispatchState' | 'waitOnPerson' | 'reviewPlace'>;

export function cardTone(task: Toned): CardTone {
  if (task.status === 'done') return 'done';
  if (taskWaitsOnPerson(task)) return 'wait';
  return task.status !== 'review' && (task.dispatchState === 'starting' || task.dispatchState === 'working') ? 'working' : 'idle';
}

const TONES: readonly CardTone[] = ['wait', 'working', 'idle', 'done'];

/** The squares' order: waiting, working, still, closed; inside each the board's own. */
export function byTone<T extends Toned>(tasks: readonly T[]): T[] {
  return TONES.flatMap((tone) => tasks.filter((t) => cardTone(t) === tone));
}

export type ToneCounts = Record<CardTone, number>;

export function countTones(tasks: readonly Toned[]): ToneCounts {
  const out: ToneCounts = { wait: 0, working: 0, idle: 0, done: 0 };
  for (const t of tasks) out[cardTone(t)] += 1;
  return out;
}

export interface VersionGroup<T> { goal: Goal; tasks: T[] }

/**
 * A project's cards split by the version that holds them. A card held by two
 * versions goes to the first, and `goals` lists the open ones first. A version
 * with no card here is listed only with `keepEmpty` (no filter is hiding them).
 */
export function splitByVersion<T extends { id: string }>(
  tasks: readonly T[], projectId: string, goals: readonly Goal[],
  { parentOf, keepEmpty }: { parentOf?: ReadonlyMap<string, string>; keepEmpty: (goal: Goal) => boolean },
): { versions: VersionGroup<T>[]; loose: T[] } {
  const groups = goals.filter((g) => laneProjectOf(g.projectId, parentOf) === projectId).map((goal): VersionGroup<T> => ({ goal, tasks: [] }));
  const home = new Map<string, VersionGroup<T>>();
  for (const group of groups) for (const id of group.goal.cardIds) if (!home.has(id)) home.set(id, group);
  const loose: T[] = [];
  for (const task of tasks) (home.get(task.id)?.tasks ?? loose).push(task);
  return { versions: groups.filter((g) => g.tasks.length > 0 || keepEmpty(g.goal)), loose };
}

/** From here down two project tiles share the width, whatever it is: a phone. */
const PHONE = 480;

export function projectColumns(width: number): number {
  return Math.min(PROJECT_TILES_MAX, Math.max(width < PHONE ? 2 : 1, Math.floor((width + TILE_GAP) / (PROJECT_TILE_MIN + TILE_GAP))));
}

export function versionColumns(width: number): number {
  return Math.max(1, Math.floor((width + TILE_GAP) / (VERSION_TILE_MIN + TILE_GAP)));
}

/** A crowded project takes two columns, so its row is not three times as tall as the others; on a phone that is the whole row, and it takes less to be crowded. */
export function tileSpan(cards: number, columns: number): number {
  return (columns >= 4 && cards > 40) || (columns === 2 && cards > 24) ? 2 : 1;
}

/** The row each tile lands on, as a dense grid fills it: every tile takes the first room it fits in. */
export function tileRows(spans: readonly number[], columns: number): number[] {
  const taken: boolean[][] = [];
  return spans.map((span) => {
    for (let row = 0; ; row++) {
      const cells = (taken[row] ??= Array<boolean>(columns).fill(false));
      for (let at = 0; at + span <= columns; at++) {
        if (cells.slice(at, at + span).some(Boolean)) continue;
        cells.fill(true, at, at + span);
        return row;
      }
    }
  });
}

/**
 * The tiles with one of them opened to the whole width: the rows above it keep
 * exactly the tiles they had, so its head does not move; its neighbours go below.
 */
export function openedOrder(ids: readonly string[], open: string, spans: readonly number[], columns: number): string[] {
  const at = ids.indexOf(open);
  if (at === -1) return [...ids];
  const rows = tileRows(spans, columns);
  const others = ids.map((id, i) => ({ id, above: rows[i]! < rows[at]! })).filter((t) => t.id !== open);
  return [...others.filter((t) => t.above).map((t) => t.id), open, ...others.filter((t) => !t.above).map((t) => t.id)];
}

/** Packs tiles of known heights in columns, each in the shortest one so far: the order reads left to right, top to bottom. */
export function packColumns(heights: readonly number[], columns: number, gap: number = TILE_GAP): number[][] {
  const out: number[][] = Array.from({ length: columns }, () => []);
  const filled = Array<number>(columns).fill(0);
  heights.forEach((h, i) => {
    const at = filled.indexOf(Math.min(...filled));
    out[at]!.push(i);
    filled[at]! += h + gap;
  });
  return out;
}

/** The side and the gap of a square in the versions view, where it does not grow. */
export const VERSION_SQUARE = 10;
export const SQUARE_GAP = 3;

/** The height of `count` squares in rows `width` wide. */
export function squaresHeight(count: number, width: number, side: number = VERSION_SQUARE): number {
  if (count === 0) return 0;
  const perRow = Math.max(1, Math.floor((width + SQUARE_GAP) / (side + SQUARE_GAP)));
  return Math.ceil(count / perRow) * (side + SQUARE_GAP) - SQUARE_GAP;
}

/** Roughly how tall a project's tile of versions is: enough to pack the columns, never to draw them. */
export function versionsTileHeight(versionCards: readonly number[], loose: number, width: number): number {
  const inner = width - 24;
  const versions = versionCards.reduce((sum, n) => sum + 76 + squaresHeight(n, inner), 0);
  return 48 + versions + (loose > 0 ? (versionCards.length > 0 ? 28 : 4) + squaresHeight(loose, inner) : 0);
}
