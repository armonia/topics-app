/**
 * THE ONE COUNT OF THE SEND-BACKS (KANBAN-RECON-06), for the boards whose card
 * reconciler is "on". Every send-back that is not a person's counts, whoever
 * made it: reviewer, coordinator, agent, server, and the deliveries refused
 * before review. Three with the same cause and object run the next round on
 * another model; the same cause after that, or six in all, stops with one
 * question. A person's word starts the count again. Stored in the database.
 */
import type { Database } from "bun:sqlite";
import { keptStatement } from "../db/kept-statement";
import { newestClaudeId } from "../providers/native/model-catalog";
import { isPersonWord, NODE_PRE_REVIEW_RED_NOTE, type RedBounceComment } from "./red-bounce";

export const MAX_SAME_CAUSE = 3;
export const MAX_ROUNDS = 6;

/** First words of the refusal `same-red-redelivery.ts` writes. */
const SAME_RED_REFUSAL = "Consegna non entrata in review: l'ultimo rosso"; // allow-italian: the note matched is Italian

export interface BounceKey { cause: "checks" | "review" | "conflict" | "other"; object: string }

export type RoundVerdict =
  | { kind: "send"; round: number; switchModel: boolean }
  | { kind: "stop"; rounds: number; why: string };

const sameKey = (a: BounceKey, b: BounceKey): boolean => a.cause === b.cause && a.object === b.object;

/** `prior` = the send-backs since the count last started; `next` = the one being asked. Pure. */
export function roundVerdict(prior: readonly BounceKey[], next: BounceKey): RoundVerdict {
  const same = prior.filter((p) => sameKey(p, next)).length;
  const what = `${next.cause}${next.object ? `: ${next.object}` : ""}`;
  if (same >= MAX_SAME_CAUSE) return { kind: "stop", rounds: prior.length, why: `the same cause came back ${same + 1} times, also after another model (${what})` };
  if (prior.length >= MAX_ROUNDS) return { kind: "stop", rounds: prior.length, why: `${prior.length} send-backs in all, the last for ${what}` };
  return { kind: "send", round: prior.length + 1, switchModel: same + 1 === MAX_SAME_CAUSE };
}

/** The `(fail)` test names of a log, without durations, sorted: the object of a red. */
export function failedTestsKey(text: string): string {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?\s*$/.exec(line);
    if (m) names.add(m[1]!);
  }
  return [...names].sort().join(" | ").slice(0, 300);
}

/** A reason with what changes at every round taken out: shas, numbers, the sender's preamble. */
export function normalizedReason(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.toLowerCase().replace(/`[0-9a-f]{7,40}`|\b[0-9a-f]{7,40}\b/g, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 200);
}

export function isReconcilerOn(db: Database, projectId: string | null | undefined): boolean {
  if (!projectId) return false;
  try {
    return (keptStatement(db, "SELECT mode FROM reconciler_boards WHERE project_id = ?").get(projectId) as { mode?: string } | null)?.mode === "on";
  } catch { return false; /* a reduced test schema has no reconciler */ }
}

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/** What the card is being sent back for, read from its state first and from the sender's words last. */
export function bounceKeyOf(db: Database, cardId: string, reason: string | null | undefined): BounceKey & { commit: string | null } {
  const row = db.query("SELECT delivery_commit AS commit_sha, checks_state AS state, checks_commit AS checked, checks_json AS json FROM tasks WHERE id = ?").get(cardId) as
    { commit_sha: string | null; state: string | null; checked: string | null; json: string | null } | null;
  const commit = row?.commit_sha ?? null;
  if (row?.state === "fail" && same(row.checked, commit)) {
    let red: { name?: string; ok?: boolean; tail?: string }[] = [];
    try { red = (JSON.parse(row.json ?? "[]") as typeof red).filter((r) => !r.ok); } catch { /* no rows: the names are unknown */ }
    const object = failedTestsKey(red.map((r) => r.tail ?? "").join("\n")) || red.map((r) => r.name ?? "").sort().join(" | ");
    return { cause: "checks", object, commit };
  }
  const review = commit
    ? db.query("SELECT object FROM card_reviews WHERE card_id = ? AND commit_sha = ? AND state = 'reject'").get(cardId, commit) as { object: string | null } | null
    : null;
  if (review) return { cause: "review", object: review.object ?? "", commit };
  if (/conflitt|conflict/i.test(reason ?? "")) return { cause: "conflict", object: "main", commit };
  return { cause: "other", object: normalizedReason(reason ?? ""), commit };
}

/** The send-backs since a person last spoke: the logged moves and the deliveries refused before review. */
export function priorBounces(db: Database, cardId: string, comments: readonly (RedBounceComment & { createdAt?: string | null })[]): BounceKey[] {
  const since = comments.filter((c) => isPersonWord(c)).map((c) => c.createdAt ?? "").sort().pop() ?? "";
  const logged = db.query("SELECT cause, object FROM card_bounce_log WHERE card_id = ? AND at > ? ORDER BY rowid").all(cardId, since) as BounceKey[];
  const refused = comments
    .filter((c) => (c.createdAt ?? "") > since && c.author === "system" && (c.content.startsWith(SAME_RED_REFUSAL) || c.content.startsWith(NODE_PRE_REVIEW_RED_NOTE)))
    .map((c): BounceKey => ({ cause: "checks", object: failedTestsKey(c.content.replace(/^ {2}/gm, "")) }));
  return [...logged, ...refused];
}

export function recordBounce(db: Database, cardId: string, key: BounceKey & { commit: string | null }, actor: string): void {
  db.run("INSERT INTO card_bounce_log (card_id, cause, object, commit_sha, actor, at) VALUES (?, ?, ?, ?, ?, ?)",
    [cardId, key.cause, key.object, key.commit, actor, new Date().toISOString()]);
}

/** A person decided on the card: the count starts again. */
export function resetBounces(db: Database, cardId: string): void {
  db.run("DELETE FROM card_bounce_log WHERE card_id = ?", [cardId]);
}

/** A model of another family than the one that has been failing. */
export function otherModel(current: string | null | undefined): string {
  return /opus/i.test(current ?? "") ? newestClaudeId("sonnet") : newestClaudeId("opus");
}

/**
 * The model the card's author runs on: the card's own, else its session's, else the board's. A card left on
 * "auto" has no model of its own and still runs on one.
 */
export function authorModel(db: Database, cardId: string): string | null {
  const read = (sql: string): string | null => {
    try {
      const m = (db.query(sql).get(cardId) as { model?: string | null } | null)?.model;
      return m && m !== "auto" ? m : null;
    } catch { return null; /* a reduced test schema has no session or board table */ }
  };
  return read("SELECT model FROM tasks WHERE id = ?")
    ?? read("SELECT topics.model AS model FROM tasks JOIN topics ON topics.id = tasks.assigned_topic_id WHERE tasks.id = ?")
    ?? read("SELECT b.dispatch_model AS model FROM tasks JOIN board_settings b ON b.project_id = tasks.project_id WHERE tasks.id = ?");
}

/** The next round runs on another model, so in a new session: the binding to the old one is dropped. */
export function switchCardModel(db: Database, cardId: string): string {
  const next = otherModel(authorModel(db, cardId));
  db.run("UPDATE tasks SET model = ?, model_effort = NULL, assigned_topic_id = NULL, assigned_agent_id = NULL, updated_at = ? WHERE id = ?",
    [next, new Date().toISOString(), cardId]);
  return next;
}
