/**
 * WHAT EACH PRE-REVIEW CHECK IS DOING, while the round goes on (KANBAN-CHECKLIVE-01).
 *
 * The card used to say «2/5» and nothing else until the verdict: which command
 * was running, since when, and which had already passed were known to the server
 * and to nobody else. They travel with the progress, inside `checks_json`, and
 * are gone with the verdict, which has the rows themselves.
 */

/** `queued`: behind other gates of this machine. `frozen`: stopped under load. `unknown`: over, and it measured nothing. */
export type CheckStepState = "waiting" | "queued" | "running" | "frozen" | "pass" | "fail" | "unknown" | "skipped";

export interface CheckStep {
  name: string;
  state: CheckStepState;
  /** Epoch ms at which the state of a check under way began. */
  since?: number;
  /** How long a check that is over ran, its queue apart. */
  ms?: number;
}

