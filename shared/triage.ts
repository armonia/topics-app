/**
 * Placement triage: the shapes of its decisions and of its routes. The Rust
 * server (`native/server-tasks/src/service/triage`) builds them, the screens
 * only show them.
 *
 * A "version" is a big card of the Plan (milestones with one title in one
 * project), a "branch" is one of its areas.
 *
 * Routes, all under `/api/boards/:projectId`:
 *
 *   GET  /triage?state=proposed|applied|rejected|undone|stale|all&taskId=
 *        -> TriageList. `state` defaults to `proposed`.
 *   POST /triage/:id/accept                     -> TriageAnswer
 *   POST /triage/:id/correct  { value }         -> TriageAnswer (applies `value`,
 *        same shape as the decision's own `value`, ids are enough)
 *   POST /triage/:id/reject   { why? }          -> TriageAnswer
 *   POST /triage/:id/undo                       -> TriageAnswer (an applied one)
 *   POST /triage/run          { dryRun? }       -> TriageRun
 *   PUT  /workflow            { triage }        -> sets the modes (`null` = inherit)
 *
 * Errors: `{ error, code }`, 404 `not_found`, 409 `conflict` (already decided,
 * or the facts no longer allow it), 400 `invalid_input`.
 *
 * Socket frame after any change: `{ type: "triage:updated", projectId }`.
 */

/** @knipignore part of the contract the server builds; no screen names it yet. */
export type TriageKind = "version" | "branch" | "dependency" | "duplicate" | "new_version" | "close_version" | "move_date";

/** `apply` does it and writes why; `propose` waits for a decision; `off` does neither. */
export type TriageMode = "apply" | "propose" | "off";

/**
 * A board with no open version proposes everything. A board with one applies
 * version, branch, dependency and duplicate and proposes the other three.
 */
export interface TriageModes {
  version: TriageMode;
  branch: TriageMode;
  dependency: TriageMode;
  duplicate: TriageMode;
  newVersion: TriageMode;
  closeVersion: TriageMode;
  moveDate: TriageMode;
}

export type TriageState = "proposed" | "applied" | "rejected" | "undone" | "stale";

export interface TriageCardRef { id: string; text: string }

export interface TriageVersionValue { version: string }
export interface TriageBranchValue { version: string; areaId: string; area: string }
export interface TriageDependencyValue { waitFor: TriageCardRef[] }
export interface TriageDuplicateValue { of: TriageCardRef }
export interface TriageNewVersionValue {
  name: string;
  /** `area` null = the cards with no area. */
  branches: { areaId: string | null; area: string | null; cards: TriageCardRef[] }[];
  /** When every card would be closed (the forecast's 90% date); null = no pace to read. */
  date: string | null;
  /** Cards with no version that are left out, each with why. */
  excluded: (TriageCardRef & { why: string })[];
}
export interface TriageCloseVersionValue { version: string; cards: number }
export interface TriageMoveDateValue { version: string; from: string; to: string }

interface Base {
  id: string;
  projectId: string;
  /** null for the decisions about a version. */
  taskId: string | null;
  /** The card's title, for the list; null for the decisions about a version. */
  taskText: string | null;
  /** One line: why. */
  reason: string;
  state: TriageState;
  createdAt: string;
  decidedAt: string | null;
  /** `triage` when applied by itself, else who decided. */
  decidedBy: string | null;
}

export type TriageDecision = Base & (
  | { kind: "version"; value: TriageVersionValue }
  | { kind: "branch"; value: TriageBranchValue }
  | { kind: "dependency"; value: TriageDependencyValue }
  | { kind: "duplicate"; value: TriageDuplicateValue }
  | { kind: "new_version"; value: TriageNewVersionValue }
  | { kind: "close_version"; value: TriageCloseVersionValue }
  | { kind: "move_date"; value: TriageMoveDateValue }
);

/** @knipignore What `GET /triage` answers: no screen reads it yet. */
export interface TriageList { items: TriageDecision[]; modes: TriageModes }
/** @knipignore What accept, correct, reject and undo answer: no screen calls them yet. */
export interface TriageAnswer { decision: TriageDecision }

/** @knipignore What a round over the whole board did, or would do with `dryRun`: no screen runs one yet. */
export interface TriageRun {
  dryRun: boolean;
  /** Without `dryRun` these are stored decisions; with it they have no id yet (`""`). */
  decisions: TriageDecision[];
  /** Open cards left with no version and in no proposal of one. */
  openWithoutVersion: number;
  /** Cards stopped for a written reason (a time, a person, a pull request) that would be moved. */
  stoppedMoved: number;
}
