/**
 * WHAT EACH PRE-REVIEW CHECK IS DOING, while the round goes on (KANBAN-CHECKLIVE-01).
 *
 * The card used to say «2/5» and nothing else until the verdict: which command
 * was running, since when, and which had already passed were known to the server
 * and to nobody else. They travel with the progress, inside `checks_json`, and
 * are gone with the verdict, which has the rows themselves.
 */
import type { CheckRun } from "./board-contract";

const STATES = ["waiting", "queued", "running", "frozen", "pass", "fail", "unknown", "skipped"] as const;
/** `queued`: behind other gates of this machine. `frozen`: stopped under load. `unknown`: over, and it measured nothing. */
export type CheckStepState = (typeof STATES)[number];

export interface CheckStep {
  name: string;
  state: CheckStepState;
  /** Epoch ms at which the state of a check under way began. */
  since?: number;
  /** How long a check that is over ran, its queue apart. */
  ms?: number;
}

export const checkStepIsOver = (step: CheckStep): boolean => ["pass", "fail", "unknown", "skipped"].includes(step.state);

/** The step a finished run leaves. */
export function stepOfRun(run: CheckRun): CheckStep {
  if (run.skipped) return { name: run.name, state: "skipped" };
  const state = run.ok ? "pass" : run.timedOut || run.notMeasured || run.spawnError ? "unknown" : "fail";
  return { name: run.name, state, ms: Math.max(0, run.ms - (run.queuedMs ?? 0)) };
}

/** The steps as `checks_json` holds them; what does not read as one is left out. */
export function readCheckSteps(raw: unknown): CheckStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    const { name, state, since, ms } = (item ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !STATES.includes(state as CheckStepState)) return [];
    return [{
      name, state: state as CheckStepState,
      ...(typeof since === "number" ? { since } : {}),
      ...(typeof ms === "number" ? { ms } : {}),
    }];
  });
}
