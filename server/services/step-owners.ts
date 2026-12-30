/**
 * The stored side of "who does each step" (`shared/step-owners.ts`). Reads fail
 * open to "nothing chosen" only where the tables do not exist (reduced test
 * schemas); a real read error propagates, so nothing automatic runs on a card
 * whose owners could not be read.
 */
import type { Database } from "bun:sqlite";
import { keptStatement } from "../db/kept-statement";
import {
  STEPS, approvalOfIntent, effectiveOwners, intentOfApproval,
  type AutoMergeIntent, type CardHold, type CardOwnership, type Step, type StepChoices, type StepOwner, type StepOwners,
} from "../../shared/step-owners";

const known = new WeakSet<Database>();

export function hasStepOwnerTables(db: Database): boolean {
  if (known.has(db)) return true;
  if (!keptStatement(db,"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_holds'").get()) return false;
  known.add(db);
  return true;
}

/** `tasks.<id>` may not be started or resumed by an agent: taken by a person, or `work = person`. */
const BARRED = `(EXISTS (SELECT 1 FROM card_holds h WHERE h.card_id = tasks.id)
  OR COALESCE(
    (SELECT s.owner FROM card_step_owners s WHERE s.card_id = tasks.id AND s.step = 'work'),
    (SELECT b.owner FROM board_step_owners b WHERE b.project_id = tasks.project_id AND b.step = 'work'),
    'ai') = 'person')`;

/** The SQL to append to the claim's WHERE. */
export function agentBarSql(db: Database): string {
  return hasStepOwnerTables(db) ? `AND NOT ${BARRED}` : "";
}

export function agentBarred(db: Database, cardId: string): boolean {
  if (!hasStepOwnerTables(db)) return false;
  return !!keptStatement(db,`SELECT 1 FROM tasks WHERE id = ? AND ${BARRED}`).get(cardId);
}

export function isHeld(db: Database, cardId: string): boolean {
  return hasStepOwnerTables(db) && !!keptStatement(db,"SELECT 1 FROM card_holds WHERE card_id = ?").get(cardId);
}

/**
 * The approval of this card is a person's: they took it, or the card itself says a person approves or reviews,
 * or that the AI asks first. No agent may approve or merge it.
 */
export function approvalIsPersons(db: Database, cardId: string): boolean {
  const row = keptStatement(db,"SELECT auto_merge_intent FROM tasks WHERE id = ?").get(cardId) as { auto_merge_intent: AutoMergeIntent | null } | null;
  const approval = approvalOfIntent(row?.auto_merge_intent);
  if (approval === "person" || approval === "ai_ask") return true;
  if (!hasStepOwnerTables(db)) return false;
  return isHeld(db, cardId)
    || !!keptStatement(db,"SELECT 1 FROM card_step_owners WHERE card_id = ? AND ((step = 'review' AND owner IN ('person', 'ai_ask')) OR (step = 'work' AND owner = 'ai_ask'))").get(cardId)
    || (cardOwners(db, cardId, false).conflict === "ai_ask" && !!keptStatement(db,"SELECT 1 FROM card_step_log WHERE card_id = ? AND step = 'conflict_by_ai'").get(cardId));
}

/**
 * A delivery waiting on a person's own hands (a conflict left to them, a review or an approval they chose):
 * they may push to the branch, so its head is read again at every round.
 */
export function deliveryWaitsOnPerson(db: Database, cardId: string, commit: string): boolean {
  if (!hasStepOwnerTables(db)) return false;
  return !!keptStatement(db,"SELECT 1 FROM card_step_log WHERE card_id = ? AND step = 'conflict_waiting' AND quote = ?").get(cardId, commit)
    || !!keptStatement(db,`SELECT 1 FROM tasks t WHERE t.id = ? AND (t.auto_merge_intent = 'no'
      OR EXISTS (SELECT 1 FROM card_step_owners s WHERE s.card_id = t.id AND s.step IN ('review', 'conflict') AND s.owner = 'person')
      OR EXISTS (SELECT 1 FROM board_step_owners b WHERE b.project_id = t.project_id AND b.step IN ('review', 'conflict') AND b.owner = 'person'
        AND NOT EXISTS (SELECT 1 FROM card_step_owners s WHERE s.card_id = t.id AND s.step = b.step)))`).get(cardId);
}

type CardRow = { id: string; project_id: string };

/** Ownership of many cards in a fixed number of queries. */
export function readOwnership(db: Database, rows: readonly CardRow[], boardAutoMerge: (projectId: string) => boolean): Map<string, CardOwnership> {
  const out = new Map<string, CardOwnership>();
  if (rows.length === 0 || !hasStepOwnerTables(db)) return out;
  const ids = JSON.stringify(rows.map((r) => r.id));
  const IN = "IN (SELECT value FROM json_each(?))";
  const boards = new Map<string, StepChoices>();
  for (const b of keptStatement(db,"SELECT project_id, step, owner FROM board_step_owners").all() as { project_id: string; step: Step; owner: StepOwner }[]) {
    boards.set(b.project_id, { ...boards.get(b.project_id), [b.step]: b.owner });
  }
  for (const r of rows) {
    out.set(r.id, { board: boards.get(r.project_id) ?? {}, card: {}, boardAutoMerge: boardAutoMerge(r.project_id), hold: null, changed: {}, reviewOkCommit: null, conflictCommit: null, conflictByAi: false, personLookCommit: null });
  }
  for (const c of keptStatement(db,`SELECT card_id, step, owner FROM card_step_owners WHERE card_id ${IN}`).all(ids) as { card_id: string; step: Step; owner: StepOwner }[]) {
    out.get(c.card_id)!.card[c.step] = c.owner;
  }
  for (const h of keptStatement(db,`SELECT card_id, held_by, quote, held_at FROM card_holds WHERE card_id ${IN}`).all(ids) as { card_id: string; held_by: string; quote: string | null; held_at: string }[]) {
    out.get(h.card_id)!.hold = { by: h.held_by, quote: h.quote, at: h.held_at } satisfies CardHold;
  }
  for (const l of keptStatement(db,`SELECT card_id, step, quote, at FROM card_step_log WHERE card_id ${IN} ORDER BY rowid`).all(ids) as { card_id: string; step: string; quote: string | null; at: string }[]) {
    if ((STEPS as readonly string[]).includes(l.step)) out.get(l.card_id)!.changed[l.step as Step] = { at: l.at, quote: l.quote };
    else if (l.step === "conflict_waiting") out.get(l.card_id)!.conflictCommit = l.quote;
    else if (l.step === "conflict_by_ai") out.get(l.card_id)!.conflictByAi = true;
    else if (l.step === "conflict_exhausted") out.get(l.card_id)!.conflictStuckCommit = l.quote;
    else if (l.step === "person_look") out.get(l.card_id)!.personLookCommit = l.quote;
  }
  for (const k of keptStatement(db,`SELECT card_id, commit_sha FROM card_review_oks WHERE card_id ${IN}`).all(ids) as { card_id: string; commit_sha: string }[]) {
    out.get(k.card_id)!.reviewOkCommit = k.commit_sha;
  }
  return out;
}

export function boardChoices(db: Database, projectId: string): StepChoices {
  if (!hasStepOwnerTables(db)) return {};
  const rows = keptStatement(db,"SELECT step, owner FROM board_step_owners WHERE project_id = ?").all(projectId) as { step: Step; owner: StepOwner }[];
  return Object.fromEntries(rows.map((r) => [r.step, r.owner]));
}

/** `null` = back to the built-in default. For `approval` only `ai_ask` is stored: ai/person is the board's merge switch. */
export function setBoardChoice(db: Database, projectId: string, step: Step, owner: StepOwner | null): void {
  if (owner === null || (step === "approval" && owner !== "ai_ask")) {
    db.run("DELETE FROM board_step_owners WHERE project_id = ? AND step = ?", [projectId, step]);
    return;
  }
  db.run(
    `INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(project_id, step) DO UPDATE SET owner = excluded.owner, updated_at = excluded.updated_at`,
    [projectId, step, owner, new Date().toISOString()],
  );
}

/** The owners in force on one card. */
export function cardOwners(db: Database, cardId: string, boardAutoMerge: boolean): StepOwners {
  const row = keptStatement(db,"SELECT project_id, auto_merge_intent FROM tasks WHERE id = ?").get(cardId) as { project_id: string; auto_merge_intent: AutoMergeIntent | null } | null;
  const card: StepChoices = {};
  if (row && hasStepOwnerTables(db)) {
    for (const c of keptStatement(db,"SELECT step, owner FROM card_step_owners WHERE card_id = ?").all(cardId) as { step: Step; owner: StepOwner }[]) card[c.step] = c.owner;
  }
  return effectiveOwners({
    board: row ? boardChoices(db, row.project_id) : {},
    card,
    autoMergeIntent: row?.auto_merge_intent ?? "board",
    boardAutoMerge,
  });
}

/** Did the card choose the review step explicitly (not by board default)? */
export function reviewChosenOnCard(db: Database, cardId: string): boolean {
  return hasStepOwnerTables(db) && !!keptStatement(db,"SELECT 1 FROM card_step_owners WHERE card_id = ? AND step = 'review' AND owner != 'person'").get(cardId);
}

export interface Signature {
  actor: string;
  quote?: string | null;
}

function log(db: Database, cardId: string, step: string, owner: StepOwner | null, who: Signature): void {
  db.run("INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?, ?, ?, ?, ?, ?)", [cardId, step, owner, who.actor, who.quote ?? null, new Date().toISOString()]);
}

/** The card's choice for one step; `null` = follow the board again. Touches nothing else of the card. */
export function setCardChoice(db: Database, cardId: string, step: Step, owner: StepOwner | null, who: Signature): void {
  db.transaction(() => {
    if (step === "approval") {
      db.run("UPDATE tasks SET auto_merge_intent = ?, updated_at = ? WHERE id = ?", [intentOfApproval(owner), new Date().toISOString(), cardId]);
    } else {
      if (owner === null) db.run("DELETE FROM card_step_owners WHERE card_id = ? AND step = ?", [cardId, step]);
      else db.run("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, ?, ?) ON CONFLICT(card_id, step) DO UPDATE SET owner = excluded.owner", [cardId, step, owner]);
      db.run("UPDATE tasks SET updated_at = ? WHERE id = ?", [new Date().toISOString(), cardId]);
    }
    log(db, cardId, step, owner, who);
  })();
}

/** The card's stored choice for a step (`null` = follows the board). */
export function cardChoice(db: Database, cardId: string, step: Step): StepOwner | null {
  if (step === "approval") {
    const row = keptStatement(db,"SELECT auto_merge_intent FROM tasks WHERE id = ?").get(cardId) as { auto_merge_intent: AutoMergeIntent } | null;
    return approvalOfIntent(row?.auto_merge_intent);
  }
  if (!hasStepOwnerTables(db)) return null;
  return (keptStatement(db,"SELECT owner FROM card_step_owners WHERE card_id = ? AND step = ?").get(cardId, step) as { owner: StepOwner } | null)?.owner ?? null;
}

export function takeCard(db: Database, cardId: string, who: Signature): void {
  db.transaction(() => {
    const at = new Date().toISOString();
    db.run("INSERT INTO card_holds (card_id, held_by, quote, held_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_id) DO NOTHING", [cardId, who.actor, who.quote ?? null, at]);
    db.run("UPDATE tasks SET updated_at = ? WHERE id = ?", [at, cardId]);
    log(db, cardId, "take", "person", who);
  })();
}

/** Returns false when the card was not taken. The per-step choices are left as they were. */
export function giveCardBack(db: Database, cardId: string, who: Signature): boolean {
  return db.transaction(() => {
    const gone = db.run("DELETE FROM card_holds WHERE card_id = ?", [cardId]).changes > 0;
    if (!gone) return false;
    db.run("UPDATE tasks SET updated_at = ? WHERE id = ?", [new Date().toISOString(), cardId]);
    log(db, cardId, "give_back", "ai", who);
    return true;
  })();
}

export function setReviewOk(db: Database, cardId: string, commit: string): void {
  db.run(
    "INSERT INTO card_review_oks (card_id, commit_sha, at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET commit_sha = excluded.commit_sha, at = excluded.at",
    [cardId, commit, new Date().toISOString()],
  );
}

export function reviewOkCommit(db: Database, cardId: string): string | null {
  if (!hasStepOwnerTables(db)) return null;
  return (keptStatement(db,"SELECT commit_sha FROM card_review_oks WHERE card_id = ?").get(cardId) as { commit_sha: string } | null)?.commit_sha ?? null;
}

/** The `conflict = ai_ask` mark: the AI resolved a conflict, so a person is asked before the land. */
export function markConflictResolvedByAi(db: Database, cardId: string): void {
  log(db, cardId, "conflict_by_ai", "ai_ask", { actor: "system" });
}

/** A line about one delivered commit, written once. Returns false when it was already there. */
function markCommit(db: Database, cardId: string, step: "conflict_waiting" | "person_look", commit: string | null): boolean {
  if (!commit || !hasStepOwnerTables(db)) return false;
  if (keptStatement(db,"SELECT 1 FROM card_step_log WHERE card_id = ? AND step = ? AND quote = ?").get(cardId, step, commit)) return false;
  log(db, cardId, step, "person", { actor: "system", quote: commit });
  db.run("UPDATE tasks SET updated_at = ? WHERE id = ?", [new Date().toISOString(), cardId]);
  return true;
}

/** The automatic land leaves this delivered commit to a person: the card says so. */
export function markPersonLook(db: Database, cardId: string, commit: string | null): boolean {
  return markCommit(db, cardId, "person_look", commit);
}

/** `conflict = person`: this delivered commit does not merge, and the card says it is theirs. */
export function markConflictForPerson(db: Database, cardId: string, commit: string | null): boolean {
  return markCommit(db, cardId, "conflict_waiting", commit);
}

/** What the automatic land reads of a card's owners. */
export function landOwners(db: Database, cardId: string, boardAutoMerge: boolean) {
  const owners = cardOwners(db, cardId, boardAutoMerge);
  return {
    owners,
    held: isHeld(db, cardId),
    personReviewOk: reviewOkCommit(db, cardId),
    conflictAsked: owners.conflict === "ai_ask" && hasStepOwnerTables(db)
      && !!keptStatement(db,"SELECT 1 FROM card_step_log WHERE card_id = ? AND step = 'conflict_by_ai'").get(cardId),
  };
}
