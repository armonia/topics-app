/**
 * HANDING A CHAT'S WAITS TO ANOTHER CHAT, before the first is archived.
 *
 * An archived chat is never woken by the outcome of what it launched
 * (`lib/wake-adoption.ts`), so archiving one that waits would lose the outcome.
 * The hand-over moves what decides WHO is woken: the row of a pull request wait
 * and the origin of a card. One transaction, with everything it touched written
 * beside it, so Undo puts back exactly that and nothing that changed since.
 */
import type { Database } from "bun:sqlite";
import type { CloseWait } from "../../shared/close-state";

type Moved =
  | { what: "pr-moved" | "pr-cancelled" | "pr-created"; id: string }
  | { what: "card"; id: string; origin: string | null };

export interface HandoffEnd { topicId: string; sessionKey: string }

/** How long a wait opened for the receiver lasts: the longest the pull request waits accept. */
const CREATED_WAIT_MS = 30 * 24 * 3_600_000;

export class HandoffRefused extends Error {}

/** Moves every wait or none. Returns the id Undo takes. */
export function recordHandoff(db: Database, from: HandoffEnd, to: HandoffEnd, waits: readonly CloseWait[], now: Date): { id: string; cards: string[] } {
  const id = crypto.randomUUID();
  const moved: Moved[] = [];
  const at = now.toISOString();
  db.transaction(() => {
    for (const w of waits) {
      if (w.kind === "pr" && w.repo && w.prNumber) movePullRequest(db, from, to, { repo: w.repo, prNumber: w.prNumber }, now, moved);
      else if (w.kind === "card" && w.taskId) {
        const card = db.query("SELECT origin_topic_id AS origin, COALESCE(origin_topic_id, created_by_topic_id) AS opener FROM tasks WHERE id = ?").get(w.taskId) as { origin: string | null; opener: string | null } | null;
        if (!card) throw new HandoffRefused("a card it waits for is gone");
        if (card.opener === to.topicId) continue;
        if (card.opener !== null && card.opener !== from.topicId) throw new HandoffRefused("the outcome of a card it waits for wakes a third chat");
        db.query("UPDATE tasks SET origin_topic_id = ? WHERE id = ?").run(to.topicId, w.taskId);
        moved.push({ what: "card", id: w.taskId, origin: card.origin });
      } else throw new HandoffRefused(`a wait of kind ${w.kind} cannot be handed over`);
    }
    db.query("INSERT INTO chat_close_handoffs (id, from_topic_id, to_topic_id, moved_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, from.topicId, to.topicId, JSON.stringify(moved), at);
  })();
  return { id, cards: moved.flatMap((m) => (m.what === "card" ? [m.id] : [])) };
}

function movePullRequest(db: Database, from: HandoffEnd, to: HandoffEnd, pr: { repo: string; prNumber: number }, now: Date, moved: Moved[]): void {
  const openOf = (sessionKey: string) => db.query(
    "SELECT id, until_event, expires_at FROM pr_waits WHERE session_key = ? AND repo = ? COLLATE NOCASE AND pr_number = ? AND state = 'open' AND expires_at > ?",
  ).all(sessionKey, pr.repo, pr.prNumber, now.toISOString()) as Array<{ id: string; until_event: string; expires_at: string }>;
  const theirs = openOf(to.sessionKey);
  for (const mine of openOf(from.sessionKey)) {
    // The receiver already waits for the same event at least as long: a second row would wake it twice.
    if (theirs.some((t) => t.until_event === mine.until_event && t.expires_at >= mine.expires_at)) {
      db.query("UPDATE pr_waits SET state = 'cancelled' WHERE id = ?").run(mine.id);
      moved.push({ what: "pr-cancelled", id: mine.id });
    } else {
      db.query("UPDATE pr_waits SET session_key = ? WHERE id = ?").run(to.sessionKey, mine.id);
      moved.push({ what: "pr-moved", id: mine.id });
    }
  }
  if (openOf(to.sessionKey).length > 0) return;
  // Both chats only named the pull request: without a row nothing would wake the one that stays.
  const id = crypto.randomUUID();
  db.query("INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?, ?, ?, ?, 'merged', ?, ?)")
    .run(id, to.sessionKey, pr.repo, pr.prNumber, new Date(now.getTime() + CREATED_WAIT_MS).toISOString(), now.toISOString());
  moved.push({ what: "pr-created", id });
}

/**
 * Puts back what the hand-over moved. A wait that ended meanwhile already woke
 * the receiver: it is counted as `missed`, not restored. A second call does nothing.
 */
export function undoHandoff(db: Database, from: HandoffEnd, handoffId: string, now: Date): { restored: number; missed: number; cards: string[] } | null {
  const row = db.query(
    `SELECT h.moved_json, h.to_topic_id, h.undone_at, t.session_key FROM chat_close_handoffs h LEFT JOIN topics t ON t.id = h.to_topic_id WHERE h.id = ? AND h.from_topic_id = ?`,
  ).get(handoffId, from.topicId) as { moved_json: string; to_topic_id: string; undone_at: string | null; session_key: string | null } | null;
  if (!row) return null;
  const out = { restored: 0, missed: 0, cards: [] as string[] };
  if (row.undone_at) return out;
  db.transaction(() => {
    for (const m of JSON.parse(row.moved_json) as Moved[]) {
      if (m.what === "pr-created") {
        db.query("UPDATE pr_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'").run(m.id);
        continue;
      }
      const changes = m.what === "card"
        ? db.query("UPDATE tasks SET origin_topic_id = ? WHERE id = ? AND origin_topic_id = ?").run(m.origin, m.id, row.to_topic_id).changes
        : m.what === "pr-moved"
          ? db.query("UPDATE pr_waits SET session_key = ? WHERE id = ? AND state = 'open' AND session_key = ?").run(from.sessionKey, m.id, row.session_key ?? "").changes
          : db.query("UPDATE pr_waits SET state = 'open' WHERE id = ? AND state = 'cancelled'").run(m.id).changes;
      if (changes > 0) { out.restored++; if (m.what === "card") out.cards.push(m.id); } else out.missed++;
    }
    db.query("UPDATE chat_close_handoffs SET undone_at = ? WHERE id = ?").run(now.toISOString(), handoffId);
  })();
  return out;
}
