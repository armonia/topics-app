/**
 * THE WINDOW OF AN AGENT'S REPEATED WAITS: it grows, the card never leaves todo.
 *
 * A wait the agent declares with `wait_for_condition` costs a whole turn every
 * time the window expires (the turn re-reads the card, the thread and the repo
 * to find the condition still missing). Parking on the second declaration
 * turned scheduled work into an idea nobody would pick up again, so the window
 * grows on each repeat for the same reason: 15 min, 1 h, 6 h, 24 h, then 24 h
 * again. Only when that ladder is spent and its top rung repeated does the card
 * park and ask a person (KANBAN-AGENT-WAIT-01).
 */
export const AGENT_WAIT_WINDOW_MINUTES: readonly number[] = [15, 60, 360, 1440];

/** Waits on the same reason that sleep (the ladder plus its top rung once more); the next one parks. */
export const AGENT_WAIT_STREAK_CAP: number = AGENT_WAIT_WINDOW_MINUTES.length + 1;

/** The window for the Nth consecutive wait (1-based) on the same reason. */
export function agentWaitWindowMinutes(streak: number): number {
  const i = Math.min(Math.max(streak, 1), AGENT_WAIT_WINDOW_MINUTES.length) - 1;
  return AGENT_WAIT_WINDOW_MINUTES[i]!;
}
