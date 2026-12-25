/**
 * THE ONE ANSWER TO «IS THIS COMPUTER TOO BUSY, AND WHAT IS TOPICS DOING ABOUT IT».
 *
 * Written by `server/services/machine-heat.ts`, read by every surface (board
 * chip, chat line, phone, channels service) from `GET /api/machine/heat` and the
 * `heat:state` frame, so they cannot tell different stories.
 */

/** Remedies in force, cumulative: 0 none, 1 efficiency cores, 2 new cards wait or go elsewhere, 3 self-started turns wait, 4 resumable work is paused. */
export type HeatLevel = 0 | 1 | 2 | 3 | 4;

/** The kinds of heavy work a person has a word for. */
export type HeatCauseKind = "compile" | "check" | "test";

export interface HeatJobRef {
  /** Short name of the command ("swift-build", "tsc"). */
  name: string;
  /** Null or absent: no word for it, the cause is not named. */
  kind?: HeatCauseKind | null;
  project: string | null;
  sessionKey: string | null;
}

export interface HeatSnapshot {
  level: HeatLevel;
  /** When the current episode began (epoch ms), null when calm. */
  since: number | null;
  /** The work that weighs most right now. */
  cause: HeatJobRef | null;
  /** When the cause is expected to end, from its past durations; null when unknown. */
  resumeAt: number | null;
  paused: HeatJobRef[];
  /** Set once the remedies have not been enough for ten minutes. */
  stuckSince: number | null;
  /** How the person knows the server's computer. */
  machine: "Mac" | "computer";
}

export const CALM_HEAT: HeatSnapshot = {
  level: 0, since: null, cause: null, resumeAt: null, paused: [], stuckSince: null, machine: "computer",
};
