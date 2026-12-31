/**
 * The landing path, measured: how long a card takes from "CI green" to "on main", and where it stopped.
 *
 * WHY. One card sat 30 hours between a green CI and main with seven different faults on the way, each cured
 * on its own and none seen while it happened. This module is the measure and the alarm for the whole path:
 *  - `recordPathEvent` leaves three marks in `activity_log` (`entered`, `ci_green`, `landed`) per card;
 *  - `landingPathReport` turns them into a median, a p90 and the longest waits with their cause;
 *  - `findStalledCards` names the cards that sit in the path past the threshold with nothing written on them,
 *    and `findQueuedStallAsks` the alarms GitHub's merge queue has since proved false.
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
/** @knipignore held against the Rust port by native/server-landing. */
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
 * The card's pull request against GitHub's merge queue. `out` = GitHub answered and it is not there (or
 * there is no pull request to ask about); `unknown` = GitHub did not answer, which proves nothing.
 */
export type GithubQueue = "queued" | "out" | "unknown";
export type GithubQueueReader = (projectId: string, taskId: string) => Promise<GithubQueue>;

/** How the stall question starts: the one mark that tells it from every other question on a card. */
export const STALL_ASK_PREFIX = "Fase CI ferma da ";

/**
 * Cards in the CI phase (`stage = 'ci'`, a land asked) whose thread has been silent for `limitMinutes`:
 * the path is not moving and nobody wrote why. `queued` says whether the server's own queue still holds
 * the card, which is the first thing a person would ask. A card handed to GitHub's merge queue is out of
 * the server's queue by construction, so `githubQueue` is asked before the alarm: queued there, nothing is
 * wrong; unanswered, a card the server does not hold is not called lost and the next sweep asks again.
 */
export async function findStalledCards(
  db: Database, now: number, queued: (projectId: string, taskId: string) => boolean,
  githubQueue: GithubQueueReader = async () => "out", limitMinutes = STALL_MINUTES,
): Promise<StalledCard[]> {
  const sql = "SELECT id, project_id, land_intent_at, human_ask FROM tasks WHERE archived = 0 AND stage = 'ci' AND land_intent IS NOT NULL";
  type Row = { id: string; project_id: string; land_intent_at: string | null; human_ask: string | null };
  const out: StalledCard[] = [];
  const silence = (r: Row) => {
    const last = db.query("SELECT content, created_at FROM task_comments WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(r.id) as { content: string; created_at: string } | null;
    const lastAt = Math.max(Date.parse(r.land_intent_at ?? "") || 0, Date.parse(last?.created_at ?? "") || 0);
    return { last, minutes: lastAt ? Math.floor((now - lastAt) / MIN) : 0 };
  };
  for (const seen of db.query(sql).all() as Row[]) {
    if (seen.human_ask || silence(seen).minutes < limitMinutes) continue; // already raised, or not silent
    const github = await githubQueue(seen.project_id, seen.id);
    if (github === "queued") continue;
    // GitHub took a while to answer: the card is read again, so nothing that moved meanwhile is overwritten.
    const r = db.query(`${sql} AND id = ?`).get(seen.id) as Row | null;
    if (!r || r.human_ask) continue;
    const { last, minutes } = silence(r);
    if (minutes < limitMinutes) continue;
    const onServer = queued(r.project_id, r.id);
    if (!onServer && github === "unknown") {
      console.warn(`[landing-path] ${r.id.slice(0, 8)} silent for ${minutes} min, GitHub did not answer: asked again at the next sweep`);
      continue;
    }
    const where = onServer ? "è in coda e non avanza" : "non è più in coda sul server (coda persa o card tolta)";
    out.push({
      taskId: r.id,
      projectId: r.project_id,
      silentMinutes: minutes,
      cause: `${where}; ultima parola sulla card: ${last ? `«${firstLine(last.content)}»` : "nessuna"}`,
    });
  }
  return out;
}

/**
 * Cards still carrying a stall question whose pull request is in GitHub's merge queue: nothing is left to
 * decide, and the question would keep the resume and the red bounce away from the card. The stage is not
 * asked: a card the server queue dropped because of the question has already left the `ci` column.
 */
export async function findQueuedStallAsks(db: Database, githubQueue: GithubQueueReader): Promise<Array<{ taskId: string; projectId: string }>> {
  const sql = "SELECT id, project_id FROM tasks WHERE archived = 0 AND land_intent IS NOT NULL AND human_ask LIKE ?";
  const like = `${STALL_ASK_PREFIX}%`;
  const out: Array<{ taskId: string; projectId: string }> = [];
  for (const r of db.query(sql).all(like) as Array<{ id: string; project_id: string }>) {
    if ((await githubQueue(r.project_id, r.id)) !== "queued") continue;
    if (db.query(`${sql} AND id = ?`).get(like, r.id)) out.push({ taskId: r.id, projectId: r.project_id });
  }
  return out;
}
