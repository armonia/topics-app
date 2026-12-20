/**
 * What the person chose about the goal strip above the chat, kept PER TOPIC on
 * this device: whether the whole strip is hidden and whether its steps are
 * open. It is a view preference only: the goal itself still reaches the agent
 * through the context envelope whatever is stored here.
 */
import { useCallback, useEffect, useState } from 'react';

export interface GoalBarPrefs {
  hidden: boolean;
  expanded: boolean;
}

export const GOAL_BAR_DEFAULT_PREFS: GoalBarPrefs = { hidden: false, expanded: false };

export function goalBarPrefsKey(topicId: string): string {
  return `topics.goalBar.${topicId}`;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Anything unreadable or malformed reads as the default: visible, closed. */
export function readGoalBarPrefs(topicId: string, storage: StorageLike | null = defaultStorage()): GoalBarPrefs {
  try {
    const raw = storage?.getItem(goalBarPrefsKey(topicId));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return GOAL_BAR_DEFAULT_PREFS;
    const p = parsed as Record<string, unknown>;
    return { hidden: p.hidden === true, expanded: p.expanded === true };
  } catch { return GOAL_BAR_DEFAULT_PREFS; }
}

/** Private mode or a full quota only loses the memory, never the view. */
export function writeGoalBarPrefs(topicId: string, prefs: GoalBarPrefs, storage: StorageLike | null = defaultStorage()): void {
  try { storage?.setItem(goalBarPrefsKey(topicId), JSON.stringify(prefs)); } catch { /* best effort */ }
}

export function useGoalBarPrefs(topicId: string): GoalBarPrefs & {
  setHidden: (hidden: boolean) => void;
  setExpanded: (expanded: boolean) => void;
} {
  const [state, setState] = useState(() => ({ topicId, prefs: readGoalBarPrefs(topicId) }));
  // The pane can be reused for another topic: read that topic's own choice.
  useEffect(() => {
    setState((s) => (s.topicId === topicId ? s : { topicId, prefs: readGoalBarPrefs(topicId) }));
  }, [topicId]);
  const prefs = state.topicId === topicId ? state.prefs : readGoalBarPrefs(topicId);
  const update = useCallback((patch: Partial<GoalBarPrefs>) => {
    const next = { ...readGoalBarPrefs(topicId), ...patch };
    writeGoalBarPrefs(topicId, next);
    setState({ topicId, prefs: next });
  }, [topicId]);
  return {
    ...prefs,
    setHidden: useCallback((hidden: boolean) => update({ hidden }), [update]),
    setExpanded: useCallback((expanded: boolean) => update({ expanded }), [update]),
  };
}
