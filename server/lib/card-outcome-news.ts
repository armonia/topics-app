/**
 * WHAT IS NEW ABOUT A CARD OUTCOME (`services/card-outcome-wake.ts`).
 *
 * A card that waits for its land goes round: queued again every few minutes, out
 * of review and back for CI and the queue. Each wake is a whole model turn, so a
 * frame is reduced to the FACTS a chat can be told, and only a fact it was not
 * told wakes it. The facts told are stored, so a restart does not repeat them.
 */
import type { Database } from "bun:sqlite";
import type { CardFrame, CardOutcome } from "../services/card-outcome-wake";

export interface ToldStore {
  read(sessionKey: string, taskId: string): string[];
  write(sessionKey: string, taskId: string, facts: string[]): void;
}

/** The `card_outcome_told` table. */
export function createToldStore(db: Database): ToldStore {
  return {
    read(sessionKey, taskId) {
      const row = db.query("SELECT facts FROM card_outcome_told WHERE session_key = ? AND task_id = ?")
        .get(sessionKey, taskId) as { facts: string } | null;
      return row ? (JSON.parse(row.facts) as string[]) : [];
    },
    write(sessionKey, taskId, facts) {
      db.run(
        "INSERT INTO card_outcome_told (session_key, task_id, facts, updated_at) VALUES (?, ?, ?, ?) "
          + "ON CONFLICT (session_key, task_id) DO UPDATE SET facts = excluded.facts, updated_at = excluded.updated_at",
        [sessionKey, taskId, JSON.stringify(facts), new Date().toISOString()],
      );
    },
  };
}

/** The board notes of a land that did not happen (`routes/tasks-land.ts`, written in Italian). */
const LAND_PROBLEM = /Land NON riuscito|in conflitto con main|ha fatto conflitto/; // allow-italian: matches board notes

/** The whole first line of the failed-land note newer than the last delivery, or "". */
function landProblemLine(f: Pick<CardFrame, "recentComments">): string {
  const comments = f.recentComments ?? [];
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.kind === "delivery") break;
    if (c.author !== "system" || !LAND_PROBLEM.test(c.content ?? "")) continue;
    return (c.content ?? "").split("\n")[0]!.trim();
  }
  return "";
}

/** `landProblemLine`, short enough for the wake text. */
export function landProblem(f: Pick<CardFrame, "recentComments">): string {
  const line = landProblemLine(f);
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

/**
 * A frame cuts a comment at 1200 or 620 characters depending on what follows it
 * (`tasks/shared-card-read.ts`): a comment is compared up to the shorter cut, the
 * part that always travels. The question travels whole and is compared whole.
 */
const COMMENT_CHARS_ALWAYS_SENT = 620;
const hash = (text: string) => Bun.hash(text).toString(36);
const hashComment = (text: string) => hash(text.slice(0, COMMENT_CHARS_ALWAYS_SENT));

export function factsOf(f: CardFrame, outcome: CardOutcome): string[] {
  if (outcome === "done" || outcome === "failed") return [outcome];
  const problem = landProblemLine(f);
  const land = problem ? [`land:${hashComment(problem)}`] : [];
  if (outcome === "land_failed") return land;
  const delivery = [...(f.recentComments ?? [])].reverse().find((c) => c.kind === "delivery");
  const ask = (f.humanAsk ?? "").trim();
  return [
    ...(delivery ? [`delivery:${delivery.messageId ?? ""}:${hashComment(delivery.content ?? "")}`] : []),
    ...(f.deliveryCommit ? [`commit:${f.deliveryCommit}`] : []),
    ...(ask ? [`ask:${hash(ask)}`] : []),
    ...(f.checksState === "fail" ? [`red:${f.deliveryCommit ?? ""}`] : []),
    ...land,
  ];
}

/**
 * Does the frame say something the chat was not told? A commit counts only when
 * the card ENTERS the outcome. A review that names neither a delivery nor a
 * commit cannot be compared: entering it counts (a lost wake costs more).
 */
export function newsIn(told: ReadonlySet<string>, facts: string[], outcome: CardOutcome, entered: boolean): boolean {
  if (entered && outcome === "review" && !facts.some((f) => f.startsWith("delivery:") || f.startsWith("commit:"))) return true;
  return facts.some((f) => !told.has(f) && (entered || !f.startsWith("commit:")));
}

/** After a new delivery the same question, red or failed land is news again. */
export function mergeFacts(told: string[], facts: string[]): string[] {
  const redelivered = facts.some((f) => f.startsWith("delivery:") && !told.includes(f));
  const kept = redelivered ? told.filter((f) => !/^(ask|red|land):/.test(f)) : told;
  return [...new Set([...kept, ...facts])];
}

/**
 * Forgets what the card's move made untrue. `done` and `failed` go once the card
 * is elsewhere. The delivery and its commit go when the card is reopened, or sent
 * back to work with no decision to land it: coming back is then news, even with
 * the same delivery. True when something went.
 */
export function dropStale(facts: Set<string>, outcome: CardOutcome | null, sentBack: boolean): boolean {
  let reopened = false;
  for (const ending of ["done", "failed"]) if (ending !== outcome && facts.delete(ending)) reopened = true;
  let dropped = reopened;
  if (!reopened && !sentBack) return dropped;
  for (const f of facts) if (/^(delivery|commit):/.test(f)) dropped = facts.delete(f);
  return dropped;
}

/** Stored while an outcome waits to go out: a restart in between must not take it as told. */
export const owedMark = (outcome: CardOutcome) => `owed:${outcome}`;
