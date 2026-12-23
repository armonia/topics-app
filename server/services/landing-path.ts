/**
 * The landing path, measured: how long a card takes from "CI green" to "on main", and where it stopped.
 *
 * WHY. One card sat 30 hours between a green CI and main with seven different faults on the way, each cured
 * on its own and none seen while it happened. This module is the measure and the alarm for the whole path:
 *  - `recordPathEvent` leaves three marks in `activity_log` (`entered`, `ci_green`, `landed`) per card;
 *  - `landingPathReport` turns them into a median, a p90 and the longest waits with their cause;
 *  - `findStalledCards` names the cards that sit in the path past the threshold with nothing written on them.
 */

import type { Database } from "bun:sqlite";

export const PATH_CATEGORY = "landing-path";
export type PathEvent = "entered" | "ci_green" | "landed" | "approved" | "approved_over_red";

/** A card in the path with no word on its thread for this long is a fault that surfaces by itself. */
export const STALL_MINUTES = 60;
const MIN = 60_000;

/** Best-effort: the measure never breaks the land it watches. Written on the caller's own db handle. */
export function recordPathEvent(db: Database, taskId: string, event: PathEvent): void {
  try {
    db.run(
      "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, ?, 'info', ?, 'task', ?)",
      [crypto.randomUUID(), new Date().toISOString(), PATH_CATEGORY, event, taskId],
    );
  } catch (err) { console.warn("[landing-path] mark not written:", (err as Error)?.message || err); }
}

/**
 * When a person or the crew last approved the card through the review route, ISO, or null.
 * `approved` is written there and nowhere else: a re-delivery of the same commit, a sweep or an
 * automatic land never writes it, so it is the one clock that says "approved after the removal".
 */
export function lastApprovalAt(db: Database, taskId: string): string | null {
  return lastMarkAt(db, taskId, "approved");
}

/** When the card was last approved OVER a merge group's red (`force`), ISO, or null. */
export function lastForcedApprovalAt(db: Database, taskId: string): string | null {
  return lastMarkAt(db, taskId, "approved_over_red");
}

function lastMarkAt(db: Database, taskId: string, event: PathEvent): string | null {
  try {
    const row = db.query("SELECT MAX(timestamp) AS at FROM activity_log WHERE category = ? AND title = ? AND entity_type = 'task' AND entity_id = ?")
      .get(PATH_CATEGORY, event, taskId) as { at: string | null } | null;
    return row?.at ?? null;
  } catch { return null; }
}

export interface PathCard {
  taskId: string;
  greenAt: number;
  landedAt: number;
  minutes: number;
  /** The longest silence between two marks or comments on the way, and what was written just before it. */
  longestWaitMinutes: number;
  cause: string;
}

export interface PathReport {
  days: number;
  cards: number;
  medianMinutes: number | null;
  p90Minutes: number | null;
  longest: PathCard[];
}

export function rank(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

interface EventRow { entity_id: string; title: string; timestamp: string }
interface CommentRow { task_id: string; content: string; created_at: string }

const firstLine = (s: string) => s.split("\n")[0]!.replace(/\s+/g, " ").trim().slice(0, 200);

/** Pure on the rows it reads: the same db and `now` give the same report. */
export function landingPathReport(db: Database, now: number, days = 7, top = 10): PathReport {
  const since = new Date(now - days * 24 * 60 * MIN).toISOString();
  const events = db.query(
    "SELECT entity_id, title, timestamp FROM activity_log WHERE category = ? AND timestamp >= ? ORDER BY timestamp",
  ).all(PATH_CATEGORY, new Date(now - (days + 14) * 24 * 60 * MIN).toISOString()) as EventRow[];
  const byCard = new Map<string, EventRow[]>();
  for (const e of events) {
    const list = byCard.get(e.entity_id) ?? [];
    list.push(e);
    byCard.set(e.entity_id, list);
  }
  const cards: PathCard[] = [];
  for (const [taskId, evs] of byCard) {
    const landed = [...evs].reverse().find((e) => e.title === "landed" && e.timestamp >= since);
    if (!landed) continue;
    // The green that opened the path that ended here: the last one before the land.
    const green = [...evs].reverse().find((e) => e.title === "ci_green" && e.timestamp <= landed.timestamp);
    if (!green) continue;
    const greenAt = Date.parse(green.timestamp);
    const landedAt = Date.parse(landed.timestamp);
    const comments = db.query(
      "SELECT task_id, content, created_at FROM task_comments WHERE task_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at",
    ).all(taskId, green.timestamp, landed.timestamp) as CommentRow[];
    const marks = [
      { at: greenAt, what: "CI verde" },
      ...comments.map((c) => ({ at: Date.parse(c.created_at), what: firstLine(c.content) })),
      { at: landedAt, what: "su main" },
    ].filter((m) => Number.isFinite(m.at)).sort((a, b) => a.at - b.at);
    let wait = 0;
    let cause = "nessuna traccia scritta sulla card";
    for (let i = 0; i + 1 < marks.length; i++) {
      const gap = marks[i + 1]!.at - marks[i]!.at;
      if (gap > wait) { wait = gap; cause = `dopo «${marks[i]!.what}»`; }
    }
    cards.push({ taskId, greenAt, landedAt, minutes: Math.round((landedAt - greenAt) / MIN), longestWaitMinutes: Math.round(wait / MIN), cause });
  }
  const minutes = cards.map((c) => c.minutes);
  return {
    days,
    cards: cards.length,
    medianMinutes: rank(minutes, 0.5),
    p90Minutes: rank(minutes, 0.9),
    longest: [...cards].sort((a, b) => b.minutes - a.minutes).slice(0, top),
  };
}

export interface StalledCard {
  taskId: string;
  projectId: string;
  silentMinutes: number;
  cause: string;
}

/**
 * Cards in the CI phase (`stage = 'ci'`, a land asked) whose thread has been silent for `limitMinutes`:
 * the path is not moving and nobody wrote why. `queued` says whether the server's own queue still holds
 * the card, which is the first thing a person would ask.
 */
export function findStalledCards(db: Database, now: number, queued: (projectId: string, taskId: string) => boolean, limitMinutes = STALL_MINUTES): StalledCard[] {
  const rows = db.query(
    "SELECT id, project_id, land_intent_at, human_ask FROM tasks WHERE archived = 0 AND stage = 'ci' AND land_intent IS NOT NULL",
  ).all() as Array<{ id: string; project_id: string; land_intent_at: string | null; human_ask: string | null }>;
  const out: StalledCard[] = [];
  for (const r of rows) {
    if (r.human_ask) continue; // already raised
    const last = db.query("SELECT content, created_at FROM task_comments WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(r.id) as { content: string; created_at: string } | null;
    const lastAt = Math.max(Date.parse(r.land_intent_at ?? "") || 0, Date.parse(last?.created_at ?? "") || 0);
    if (!lastAt) continue;
    const silent = Math.floor((now - lastAt) / MIN);
    if (silent < limitMinutes) continue;
    const where = queued(r.project_id, r.id) ? "è in coda e non avanza" : "non è più in coda sul server (coda persa o card tolta)";
    out.push({
      taskId: r.id,
      projectId: r.project_id,
      silentMinutes: silent,
      cause: `${where}; ultima parola sulla card: ${last ? `«${firstLine(last.content)}»` : "nessuna"}`,
    });
  }
  return out;
}
