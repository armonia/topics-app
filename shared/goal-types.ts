/**
 * The chat goal as server and client exchange it. Re-exported by `./types`,
 * which stays the import path for both halves.
 */

// ────────────────────────────────────────────────────────────────────────────
// Goal della chat (3.4)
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

/** Un passo del piano dichiarato dall'agente, nell'ordine in cui l'ha scritto. */
export interface GoalStep {
  id: string;
  goalId: string;
  position: number;
  content: string;
  status: GoalStepStatus;
  updatedAt: string;
}

/**
 * L'obiettivo di una conversazione: l'equivalente in chat di un task di board.
 *
 * Vive fuori dal transcript apposta — un messaggio verrebbe compattato, editato
 * e ramificato, e finirebbe per esistere in tre versioni. Da qui l'envelope lo
 * inietta come system block a ogni turno, quindi sopravvive alla compattazione:
 * è l'unico pezzo di contesto di cui il modello non perde mai il filo.
 */
export interface TopicGoal {
  id: string;
  topicId: string;
  content: string;
  status: GoalStatus;
  /** Chi l'ha scritto: 'human' (dettato) o 'agent' (proposto dal suo piano). */
  createdBy: 'human' | 'agent';
  createdAt: string;
  /** Quando è passato a uno stato finale; null finché è `active`. */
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
 * Forma del broadcast WS `goal:updated`.
 *
 * Porta il goal INTERO, non il solo id: è un oggetto piccolo che cambia di
 * rado, e mandare un puntatore costringerebbe ogni finestra aperta a una GET
 * per un dato che avevamo già in mano. `null` è lo stato legittimo «non c'è un
 * obiettivo attivo» — spegne la barra senza bisogno di un evento a parte.
 */
export interface WSGoalUpdatedMessage {
  type: 'goal:updated';
  topicId: string;
  goal: TopicGoal | null;
}
