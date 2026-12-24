/**
 * The chat goal as server and client exchange it. Re-exported by `./types`,
 * which stays the import path for both halves.
 */

// ────────────────────────────────────────────────────────────────────────────
// Chat goal (3.4)
// ────────────────────────────────────────────────────────────────────────────

export const GOAL_STATUSES = ['active', 'achieved', 'abandoned'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GOAL_STEP_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type GoalStepStatus = (typeof GOAL_STEP_STATUSES)[number];

/**
 * The state of the AUTO-CONTINUATION loop, which is not the state of the goal.
 *
 * A goal can be `active` with its loop `stopped`: the objective stays in the
 * context of every turn, nobody chases it on its own any more. Keeping the two
 * apart is what lets the human press Stop without abandoning the goal, and lets
 * the ceiling fire without pretending the goal is over.
 */
export const GOAL_LOOP_STATES = ['running', 'blocked', 'stopped'] as const;
export type GoalLoopState = (typeof GOAL_LOOP_STATES)[number];

/** One step of the plan declared by the agent, in the order it wrote it. */
export interface GoalStep {
  id: string;
  goalId: string;
  position: number;
  content: string;
  status: GoalStepStatus;
  updatedAt: string;
}

/**
 * The goal of a conversation: the chat counterpart of a board task.
 *
 * It lives outside the transcript on purpose: a message gets compacted, edited
 * and branched, and would end up existing in three versions. The envelope
 * injects it from here as a system block on every turn, so it survives
 * compaction: the one piece of context the model never loses track of.
 */
export interface TopicGoal {
  id: string;
  topicId: string;
  content: string;
  status: GoalStatus;
  /** Who wrote it: 'human' (dictated) or 'agent' (proposed from its plan). */
  createdBy: 'human' | 'agent';
  createdAt: string;
  /** When it moved to a final status; null while it is `active`. */
  closedAt: string | null;
  steps: GoalStep[];
  /** Auto-continuations already spent on this goal, consecutive. */
  continuations: number;
  /** Turns in a row that ran no tool. Two of them stop the loop. */
  idleTurns: number;
  /** Whether the end-of-turn loop still chases this goal. */
  loopState: GoalLoopState;
}

/**
 * Shape of the `goal:updated` WS broadcast.
 *
 * It carries the WHOLE goal, not just its id: the object is small and changes
 * rarely, and a pointer would force every open window into a GET for data we
 * already had in hand. `null` is the legitimate "no active goal" state: it
 * turns the bar off with no separate event.
 */
export interface WSGoalUpdatedMessage {
  type: 'goal:updated';
  topicId: string;
  goal: TopicGoal | null;
}
