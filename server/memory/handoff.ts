/**
 * Handoffs between sessions (CTX-MEM-02). Addressed to a session id or a card
 * id, delivered once, only on an exact match. Never by repository or folder:
 * the repository is deliberately not a parameter of any function here.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "crypto";

export interface Handoff {
  id: string;
  fromSession: string | null;
  toSession: string | null;
  toCard: string | null;
  body: string;
  createdAt: string;
  deliveredAt: string | null;
  deliveredTo: string | null;
}

interface Row {
  id: string;
  from_session: string | null;
  to_session: string | null;
  to_card: string | null;
  body: string;
  created_at: string;
  delivered_at: string | null;
  delivered_to: string | null;
}

const toHandoff = (r: Row): Handoff => ({
  id: r.id,
  fromSession: r.from_session,
  toSession: r.to_session,
  toCard: r.to_card,
  body: r.body,
  createdAt: r.created_at,
  deliveredAt: r.delivered_at,
  deliveredTo: r.delivered_to,
});

export interface NewHandoff {
  fromSession?: string | null;
  toSession?: string | null;
  toCard?: string | null;
  body: string;
}

/** A handoff without addressee is stored and waits, visible; nothing delivers it. */
export function createHandoff(db: Database, input: NewHandoff, now = new Date()): Handoff {
  const id = randomUUID();
  db.run(
    "INSERT INTO handoffs (id, from_session, to_session, to_card, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [id, input.fromSession || null, input.toSession || null, input.toCard || null, input.body, now.toISOString()],
  );
  return toHandoff(db.query("SELECT * FROM handoffs WHERE id = ?").get(id) as Row);
}

/**
 * The oldest undelivered handoff addressed to exactly this session or card,
 * marked delivered in the same transaction so two concurrent starts cannot
 * both get it. A caller that names neither gets nothing.
 */
export function takeNextHandoff(db: Database, who: { session?: string | null; card?: string | null }, now = new Date()): Handoff | null {
  const session = who.session || null;
  const card = who.card || null;
  if (!session && !card) return null;
  const run = db.transaction((): Handoff | null => {
    const row = db
      .query(
        `SELECT * FROM handoffs
         WHERE delivered_at IS NULL
           AND ((? IS NOT NULL AND to_session = ?) OR (? IS NOT NULL AND to_card = ?))
         ORDER BY created_at, rowid LIMIT 1`,
      )
      .get(session, session, card, card) as Row | null;
    if (!row) return null;
    const deliveredTo = session ?? card!;
    db.run("UPDATE handoffs SET delivered_at = ?, delivered_to = ? WHERE id = ?", [now.toISOString(), deliveredTo, row.id]);
    return toHandoff({ ...row, delivered_at: now.toISOString(), delivered_to: deliveredTo });
  });
  return run();
}

/** Every handoff, waiting first, for System › Memories. */
export function listHandoffs(db: Database, limit = 100): Handoff[] {
  return (db.query("SELECT * FROM handoffs ORDER BY delivered_at IS NOT NULL, created_at DESC LIMIT ?").all(limit) as Row[]).map(toHandoff);
}
