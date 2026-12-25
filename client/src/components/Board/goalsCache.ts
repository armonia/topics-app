/**
 * The goals kept between two loads, so the board draws them at once. It shares
 * `localStorage` with the message cache: one key for every board, only areas
 * and open goals, under a fixed ceiling.
 */
import { goalsView, type PlanTree } from '../../../../shared/plan';
import type { GoalForecast } from './goals';

export const GOALS_CACHE_KEY = 'topics.board.goals';
/** Characters of the whole entry, every board together. */
export const GOALS_CACHE_MAX = 200_000;

export type CachedGoals = { tree: PlanTree | null; forecasts: [string, GoalForecast | null][] };
type Entry = { scope: string } & CachedGoals;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function entries(store: Store): Entry[] {
  try {
    const saved = JSON.parse(store.getItem(GOALS_CACHE_KEY) ?? '') as Entry[];
    return Array.isArray(saved) ? saved.filter((e) => Array.isArray(e?.tree?.projects)) : [];
  } catch { return []; } // nothing saved yet
}

export function recallGoals(scope: string, store: Store = localStorage): CachedGoals {
  return entries(store).find((e) => e.scope === scope) ?? { tree: null, forecasts: [] };
}

/** The last board first; the oldest ones leave until it fits, and a board too large for it is not kept. */
export function rememberGoals(scope: string, value: CachedGoals, store: Store = localStorage): void {
  if (!value.tree) return;
  const kept = [{ scope, tree: goalsView(value.tree, true), forecasts: value.forecasts }, ...entries(store).filter((e) => e.scope !== scope)];
  let text = JSON.stringify(kept);
  while (kept.length && text.length > GOALS_CACHE_MAX) { kept.pop(); text = JSON.stringify(kept); }
  try {
    if (kept.length) store.setItem(GOALS_CACHE_KEY, text);
    else store.removeItem(GOALS_CACHE_KEY);
  } catch { /* full or private: the next load reads the server */ }
}
