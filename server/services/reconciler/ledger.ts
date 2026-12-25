/**
 * The reconciler's memory, all of it in the database (KANBAN-RECON-02): nothing
 * that a restart must not lose lives in the process.
 *
 * `reconciler_actions` one row per (card, step, commit, round), written BEFORE
 * the effect. `reconciler_cards` the last decision per card, with the reason and
 * the time it is looked at again. `reconciler_divergences` where the shadow run
 * would have decided differently from today's code. None of them is a card table.
 */
import type { Database } from "bun:sqlite";
import type { ActionKey, Decision, ReadyPull, ReconcilerMode, Step } from "./types";

/**
 * `intent` = key written, outcome of the call unknown (a restart can leave it);
 * `sent` = the port accepted the request; `failed` = the port threw;
 * `done` = the state shows the effect; `dropped` = the card moved on first.
 */
export type ActionState = "intent" | "sent" | "failed" | "done" | "dropped";

export interface ActionRow extends ActionKey {
  state: ActionState;
  attempts: number;
  updatedAt: number;
  note: string | null;
}

export interface CardRecord {
  cardId: string;
  projectId: string;
  decision: Decision;
  /** When this very decision was first taken. */
  since: number;
  /** What the card looked like, to tell what today's code did meanwhile. */
  observed: string;
}

export interface Divergence {
  cardId: string;
  projectId: string;
  kind: "today_acted" | "today_idle";
  /** What the reconciler would have done. */
  mine: string;
  /** What today's code did. */
  today: string;
  commit: string;
  round: number;
  reason: string;
}

const OPEN: ReadonlyArray<ActionState> = ["intent", "sent", "failed"];

export function createLedger(db: Database) {
  type Raw = { card_id: string; step: Step; commit_sha: string; round: number; state: ActionState; attempts: number; updated_at: number; note: string | null };
  const toRow = (r: Raw): ActionRow => ({ cardId: r.card_id, step: r.step, commit: r.commit_sha, round: r.round, state: r.state, attempts: r.attempts, updatedAt: r.updated_at, note: r.note });
  const keyArgs = (k: ActionKey) => [k.cardId, k.step, k.commit, k.round] as const;
  const WHERE_KEY = "card_id = ? AND step = ? AND commit_sha = ? AND round = ?";

  return {
    modeOf(projectId: string): ReconcilerMode {
      const r = db.query("SELECT mode FROM reconciler_boards WHERE project_id = ?").get(projectId) as { mode: ReconcilerMode } | null;
      return r?.mode ?? "off";
    },
    setMode(projectId: string, mode: ReconcilerMode, now: number): void {
      db.run(
        "INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at",
        [projectId, mode, now],
      );
      // A board switched off forgets its snapshots: switching it on again must not compare with old ones.
      if (mode === "off") {
        db.run("DELETE FROM reconciler_cards WHERE project_id = ?", [projectId]);
        db.run("DELETE FROM reconciler_pulls WHERE project_id = ?", [projectId]);
      }
    },

    /** Replaces a board's list; a pull request already on it keeps the time it was first seen ready. */
    savePulls(projectId: string, pulls: readonly ReadyPull[], now: number): void {
      db.transaction(() => {
        const seen = new Map<number, number>(this.pulls(projectId).map((p) => [p.number, p.since]));
        db.run("DELETE FROM reconciler_pulls WHERE project_id = ?", [projectId]);
        for (const p of pulls) {
          db.run(
            "INSERT OR REPLACE INTO reconciler_pulls (project_id, number, title, url, owner, next_step, since) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [projectId, p.number, p.title, p.url, p.owner, p.next, seen.get(p.number) ?? now],
          );
        }
      })();
    },
    /** Oldest first; every board when none is named. */
    pulls(projectId?: string): Array<ReadyPull & { projectId: string; since: number }> {
      return db.query(
        `SELECT project_id AS projectId, number, title, url, owner, next_step AS next, since
           FROM reconciler_pulls ${projectId ? "WHERE project_id = ?" : ""} ORDER BY since, number`,
      ).all(...(projectId ? [projectId] : [])) as Array<ReadyPull & { projectId: string; since: number }>;
    },
    activeBoards(): Array<{ projectId: string; mode: ReconcilerMode }> {
      return (db.query("SELECT project_id AS projectId, mode FROM reconciler_boards WHERE mode <> 'off'").all()) as Array<{ projectId: string; mode: ReconcilerMode }>;
    },

    action(key: ActionKey): ActionRow | null {
      const r = db.query(`SELECT * FROM reconciler_actions WHERE ${WHERE_KEY}`).get(...keyArgs(key)) as Raw | null;
      return r ? toRow(r) : null;
    },
    openActions(cardId: string): ActionRow[] {
      const rows = db.query("SELECT * FROM reconciler_actions WHERE card_id = ? AND state IN ('intent','sent','failed') ORDER BY created_at").all(cardId) as Raw[];
      return rows.map(toRow);
    },
    /** Writes the key before the effect. `false` = a finished row holds it: do not act. */
    claim(key: ActionKey, now: number): boolean {
      const r = db.run(
        `INSERT INTO reconciler_actions (card_id, step, commit_sha, round, state, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'intent', 1, ?, ?)
         ON CONFLICT(card_id, step, commit_sha, round) DO UPDATE SET state = 'intent', attempts = attempts + 1, updated_at = excluded.updated_at, note = NULL
         WHERE reconciler_actions.state IN (${OPEN.map((s) => `'${s}'`).join(",")}, 'dropped')`,
        [...keyArgs(key), now, now],
      );
      return r.changes > 0;
    },
    settle(key: ActionKey, state: ActionState, now: number, note: string | null = null): void {
      db.run(`UPDATE reconciler_actions SET state = ?, note = ?, updated_at = ? WHERE ${WHERE_KEY}`, [state, note, now, ...keyArgs(key)]);
    },

    /** Forgets the attempts of one key: a new request starts the count again. */
    reset(key: ActionKey): void {
      db.run(`DELETE FROM reconciler_actions WHERE ${WHERE_KEY}`, [...keyArgs(key)]);
    },

    card(cardId: string): CardRecord | null {
      const r = db.query("SELECT * FROM reconciler_cards WHERE card_id = ?").get(cardId) as
        | { card_id: string; project_id: string; kind: Decision["kind"]; step: Step | null; commit_sha: string | null; round: number | null; reason: string | null; resume_at: number | null; since: number; observed: string }
        | null;
      if (!r) return null;
      const decision: Decision =
        r.kind === "act" ? { kind: "act", step: r.step!, commit: r.commit_sha ?? "", round: r.round ?? 0, reason: r.reason ?? "" }
          : r.kind === "none" ? { kind: "none" }
            : { kind: r.kind, reason: r.reason ?? "", resumeAt: r.resume_at ?? 0 };
      return { cardId: r.card_id, projectId: r.project_id, decision, since: r.since, observed: r.observed };
    },
    cardIds(projectId: string): string[] {
      return (db.query("SELECT card_id AS id FROM reconciler_cards WHERE project_id = ?").all(projectId) as Array<{ id: string }>).map((r) => r.id);
    },
    /**
     * Keeps `since`, and the resume time, while the same answer holds: a wait
     * that is rewritten every pass would otherwise never come due.
     */
    saveCard(cardId: string, projectId: string, decision: Decision, observed: string, now: number): Decision {
      const prev = this.card(cardId);
      const p = prev?.decision;
      const same = !!p && p.kind === decision.kind && JSON.stringify({ ...p, resumeAt: 0 }) === JSON.stringify({ ...decision, resumeAt: 0 });
      let d = decision;
      if (same && (p.kind === "wait" || p.kind === "person") && p.resumeAt > now && (d.kind === "wait" || d.kind === "person")) {
        d = { ...d, resumeAt: Math.min(p.resumeAt, d.resumeAt) };
      }
      db.run(
        `INSERT INTO reconciler_cards (card_id, project_id, kind, step, commit_sha, round, reason, resume_at, since, observed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(card_id) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind, step = excluded.step, commit_sha = excluded.commit_sha,
           round = excluded.round, reason = excluded.reason, resume_at = excluded.resume_at, since = excluded.since, observed = excluded.observed, updated_at = excluded.updated_at`,
        [
          cardId, projectId, d.kind,
          d.kind === "act" ? d.step : null,
          d.kind === "act" ? d.commit : null,
          d.kind === "act" ? d.round : null,
          d.kind === "none" ? null : d.reason,
          d.kind === "wait" || d.kind === "person" ? d.resumeAt : null,
          same ? prev!.since : now,
          observed, now,
        ],
      );
      return d;
    },
    forgetCard(cardId: string): void {
      db.run("DELETE FROM reconciler_cards WHERE card_id = ?", [cardId]);
    },

    /** One row per (card, kind, mine, today, commit, round): a standing difference is not logged twice. */
    recordDivergence(d: Divergence, now: number): void {
      db.run(
        `INSERT OR IGNORE INTO reconciler_divergences (card_id, project_id, kind, mine, today, commit_sha, round, reason, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [d.cardId, d.projectId, d.kind, d.mine, d.today, d.commit, d.round, d.reason, now],
      );
    },
    divergences(projectId: string, limit = 200): Array<Divergence & { at: number }> {
      return db.query(
        `SELECT card_id AS cardId, project_id AS projectId, kind, mine, today, commit_sha AS "commit", round, reason, at
           FROM reconciler_divergences WHERE project_id = ? ORDER BY at DESC, rowid DESC LIMIT ?`,
      ).all(projectId, limit) as Array<Divergence & { at: number }>;
    },
    cards(projectId: string): Array<{ cardId: string; decision: Decision; since: number }> {
      return this.cardIds(projectId).map((id) => {
        const c = this.card(id)!;
        return { cardId: id, decision: c.decision, since: c.since };
      });
    },
  };
}

export type Ledger = ReturnType<typeof createLedger>;
