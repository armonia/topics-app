/**
 * The forecast of every big card, computed here and kept ready in
 * `plan_forecasts`: a read is one row. A pass runs only when board or Plan
 * changed (or the day did, which moves trends and brake). SQL and arithmetic
 * only, no model.
 */
import type { Database } from "bun:sqlite";
import { isAgentWorking, parseStatusEvent } from "../../shared/board";
import { waitOnPerson } from "../../shared/waits-on-person";
import { reviewWaits } from "./tasks/review-waits";
import {
  TREND_DAYS, enoughForFirstEta, eta90Of,
  type BrakeQueue, type ForecastBrake, type ForecastTrends, type PlanForecast,
} from "../../shared/plan-forecast";
import { resolveOwnerNames } from "./app-settings";
import { readWorkflowRules } from "./board-workflow";
import { bigCardGroups, titleKey, type BigCardGroup } from "./plan-big-card";

const HOUR_MS = 3_600_000;

interface Card {
  id: string; status: string; stage: string | null; description: string | null; created_at: string; updated_at: string;
  completed_at: string | null; parent_task_id: string | null; human_ask: string | null; human_ask_class: string | null;
  review_at: string | null; ai_review_reminded_at: string | null; ai_review_person_commit: string | null;
  delivery_commit: string | null; dispatch_state: string | null; dispatch_error: string | null; dispatch_attempts: number | null;
  in_progress_at: string | null; delivered_by: string | null; delivered_reason: string | null;
  blocked_by_task_id: string | null; wait_since: string | null; project_id: string;
}
interface Comment { task_id: string; content: string; kind: string | null; author: string | null; message_id: string | null; quiet: number | null; created_at: string }

const CARD_COLUMNS = `id, project_id, status, stage, description, created_at, updated_at, completed_at, parent_task_id, human_ask,
  human_ask_class, review_at, ai_review_reminded_at, ai_review_person_commit, delivery_commit, dispatch_state, dispatch_error,
  dispatch_attempts, in_progress_at, delivered_by, delivered_reason, blocked_by_task_id, wait_since`;

/** `?` lists in chunks: SQLite caps the variables of one statement. */
function inChunks<T>(db: Database, ids: readonly string[], sql: (marks: string) => string, extra: string[] = []): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const row of db.query(sql(chunk.map(() => "?").join(","))).all(...chunk, ...extra) as T[]) out.push(row);
  }
  return out;
}

/**
 * The mother cards of the branches. A sub-card is a step of its mother and is
 * never counted; a mother with no place of her own goes where her sub-card was
 * put, as in the Plan.
 */
function loadCards(db: Database, groups: readonly BigCardGroup[]) {
  const branchOf = new Map<string, string>();
  for (const [g, group] of groups.entries()) {
    for (const [b, branch] of group.branches.entries()) for (const id of branch.taskIds) branchOf.set(id, `${g}:${b}`);
  }
  const cards = new Map<string, Card>();
  const subCards: Card[] = [];
  for (const c of inChunks<Card>(db, [...branchOf.keys()], (m) => `SELECT ${CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id IN (${m})`)) {
    if (c.parent_task_id) subCards.push(c); else cards.set(c.id, c);
  }
  if (!subCards.length) return { cards, branchOf };
  // A mother with her own link stays where it is, even outside every big card.
  const placed = new Set<string>(
    (db.query(`SELECT task_id AS id FROM plan_task_links UNION SELECT task_id FROM plan_loose_cards`).all() as { id: string }[]).map((r) => r.id),
  );
  const cardOf = db.query(`SELECT ${CARD_COLUMNS} FROM tasks WHERE archived = 0 AND id = ?`);
  for (const sub of subCards) {
    const seen = new Set<string>();
    let mother: Card = sub;
    while (mother.parent_task_id && !seen.has(mother.id)) {
      seen.add(mother.id);
      const up = cardOf.get(mother.parent_task_id) as Card | null;
      if (!up || up.project_id !== mother.project_id) break;
      mother = up;
    }
    if (mother.parent_task_id || cards.has(mother.id) || placed.has(mother.id)) continue;
    cards.set(mother.id, mother);
    branchOf.set(mother.id, branchOf.get(sub.id)!);
  }
  return { cards, branchOf };
}

const dayKey = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

function trendsOf(cards: readonly Card[], history: ReadonlyMap<string, Comment[]>, nowMs: number): ForecastTrends {
  const today = new Date(nowMs);
  const days = Array.from({ length: TREND_DAYS }, (_, i) =>
    dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (TREND_DAYS - 1 - i), 12).getTime()));
  const index = new Map(days.map((d, i) => [d, i]));
  const lives: number[][] = days.map(() => []);
  const sent = days.map(() => 0);
  const passed = days.map(() => 0);
  for (const c of cards) {
    const closed = c.status === "done" ? Date.parse(c.completed_at ?? "") : NaN;
    const at = Number.isFinite(closed) ? index.get(dayKey(closed)) : undefined;
    if (at !== undefined) lives[at]!.push(Math.max(0, closed - Date.parse(c.created_at)) / HOUR_MS);
    for (const h of history.get(c.id) ?? []) {
      if (h.kind !== "status") continue;
      const move = parseStatusEvent(h.content);
      const day = index.get(dayKey(Date.parse(h.created_at)));
      if (!move || move.from !== "review" || move.to === "review" || day === undefined) continue;
      if (move.to === "done") passed[day]!++;
      else sent[day]!++;
    }
  }
  const median = (list: number[]): number | null => {
    if (!list.length) return null;
    const s = [...list].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return Math.round((s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
  };
  return {
    closedPerDay: lives.map((l) => l.length),
    lifeHours: lives.map(median),
    bounceShare: sent.map((n, i) => (n + passed[i]! === 0 ? null : n / (n + passed[i]!))),
  };
}

export interface PlanForecaster {
  /** One pass over every big card, only if something changed. Returns the forecasts that changed. */
  pass(): PlanForecast[];
  /** The stored forecast, computed on the spot for a big card never seen; null = no such big card. */
  read(projectId: string, title: string): PlanForecast | null;
}

export function createPlanForecaster(db: Database, opts: {
  onChange?: (forecast: PlanForecast) => void;
  now?: () => number;
  ownerNames?: () => readonly string[];
} = {}): PlanForecaster {
  const clock = opts.now ?? Date.now;
  let seen = "";

  const fingerprint = (): string => {
    const row = db.query(
      `SELECT (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM tasks) AS a,
              (SELECT IFNULL(MAX(rowid), 0) FROM task_comments) AS b,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_milestones) AS c,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(updated_at), '') FROM plan_areas) AS d,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_task_links) AS e,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(created_at), '') FROM plan_loose_cards) AS f`,
    ).get() as Record<string, unknown>;
    return `${Object.values(row).join("|")}|${dayKey(clock())}`;
  };

  const stored = (projectId: string, key: string) => db.query(
    `SELECT first_eta90, brake_day, brake_label, payload FROM plan_forecasts WHERE project_id = ? AND title_key = ?`,
  ).get(projectId, key) as { first_eta90: string | null; brake_day: string | null; brake_label: BrakeQueue | null; payload: string } | null;

  function compute(groups: readonly BigCardGroup[], changed: PlanForecast[] = []): PlanForecast[] {
    const nowMs = clock();
    const nowIso = new Date(nowMs).toISOString();
    const { cards, branchOf } = loadCards(db, groups);
    const all = [...cards.values()];
    const open = all.filter((c) => c.status !== "done").map((c) => c.id);
    const since = new Date(nowMs - (TREND_DAYS + 1) * 24 * HOUR_MS).toISOString();
    // Whole threads for open cards (the wait rule reads them), recent moves for closed ones.
    const history = new Map<string, Comment[]>();
    const columns = "task_id, content, kind, author, message_id, quiet, created_at";
    const keep = (rows: Comment[]) => {
      for (const r of rows) {
        const list = history.get(r.task_id);
        if (list) list.push(r); else history.set(r.task_id, [r]);
      }
    };
    keep(inChunks<Comment>(db, open, (m) => `SELECT ${columns} FROM task_comments WHERE task_id IN (${m}) ORDER BY created_at, rowid`));
    keep(inChunks<Comment>(db, all.filter((c) => c.status === "done").map((c) => c.id),
      (m) => `SELECT ${columns} FROM task_comments WHERE task_id IN (${m}) AND kind = 'status' AND created_at >= ?`, [since]));

    const ownerNames = opts.ownerNames?.() ?? resolveOwnerNames();
    const reviewMinutes = new Map<string, number>();
    const reviewMinutesOf = (projectId: string): number => {
      let m = reviewMinutes.get(projectId);
      if (m === undefined) { try { m = readWorkflowRules(db, projectId).scheduledReviewMinutes; } catch { m = 0; } reviewMinutes.set(projectId, m); }
      return m;
    };
    const blockerOpen = db.query(`SELECT 1 FROM tasks WHERE id = ? AND archived = 0 AND status != 'done'`);

    const members = new Map<string, Card[]>();
    for (const c of all) {
      const at = branchOf.get(c.id)!;
      const list = members.get(at);
      if (list) list.push(c); else members.set(at, [c]);
    }

    const waitOf = reviewWaits(db);
    /** The queue an open card sits in and since when; `working` cards are in none. */
    const queueOf = (c: Card): { working: boolean; waiting: boolean; queue: BrakeQueue | null; since: string } => {
      const thread = history.get(c.id) ?? [];
      const moved = thread.findLast((h) => h.kind === "status")?.created_at ?? c.created_at;
      const waits = waitOf(c.id, () => waitOnPerson({
        ...c, reviewAt: c.review_at, lastPassAt: c.ai_review_reminded_at,
        reviewIntervalMinutes: c.status === "review" ? reviewMinutesOf(c.project_id) : 0,
        reviewVerdictPerson: !!c.ai_review_person_commit && c.ai_review_person_commit === c.delivery_commit,
      }, thread.map((h) => ({ content: h.content, kind: h.kind, author: h.author, messageId: h.message_id, quiet: !!h.quiet })), { ownerNames, now: nowMs }));
      const at = (queue: BrakeQueue, sinceIso = moved) => ({ working: false, waiting: queue === "waiting_person", queue, since: sinceIso });
      if (waits) return at("waiting_person", (c.status === "review" && c.review_at) || moved);
      if (isAgentWorking(c.dispatch_state)) return { working: true, waiting: false, queue: null, since: moved };
      if (c.status === "review") return at("review", c.review_at ?? moved);
      if (c.blocked_by_task_id && blockerOpen.get(c.blocked_by_task_id)) return at("blocked");
      if (c.dispatch_state === "waiting") return at("waiting_condition", c.wait_since ?? moved);
      if (c.status === "todo") return at("queued");
      if (c.status === "backlog") return at("backlog");
      return at("stalled");
    };

    const save = db.query(
      `INSERT INTO plan_forecasts (project_id, title_key, first_eta90, brake_day, brake_label, payload, computed_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(project_id, title_key) DO UPDATE SET first_eta90 = excluded.first_eta90, brake_day = excluded.brake_day,
         brake_label = excluded.brake_label, payload = excluded.payload, computed_at = excluded.computed_at`,
    );
    const results = groups.map((group, g) => {
      const hours = new Map<BrakeQueue, number>();
      let working = 0, waiting = 0;
      const mine: Card[] = [];
      const branches = group.branches.map((branch, b) => {
        const list = members.get(`${g}:${b}`) ?? [];
        const counts = { areaId: branch.areaId, area: branch.area, done: 0, total: list.length, working: 0, waiting: 0 };
        for (const c of list) {
          mine.push(c);
          if (c.status === "done") { counts.done++; continue; }
          const q = queueOf(c);
          if (q.working) counts.working++;
          if (q.waiting) counts.waiting++;
          if (q.queue) hours.set(q.queue, (hours.get(q.queue) ?? 0) + Math.max(0, nowMs - Date.parse(q.since)) / HOUR_MS);
        }
        working += counts.working;
        waiting += counts.waiting;
        return counts;
      });
      const total = mine.length;
      const closedAt = mine.filter((c) => c.status === "done").map((c) => Date.parse(c.completed_at ?? "")).filter(Number.isFinite);
      const done = mine.filter((c) => c.status === "done").length;
      const prior = stored(group.projectId, group.key);

      const etaMs = eta90Of(closedAt, total - done, nowMs);
      const eta90 = etaMs === null ? null : new Date(etaMs).toISOString();
      const firstEta90 = prior?.first_eta90 ?? (enoughForFirstEta(closedAt, total - done, nowMs) ? eta90 : null);
      const doneAt = total > 0 && done === total && closedAt.length ? new Date(Math.max(...closedAt)).toISOString() : null;
      const end = doneAt ?? eta90;
      const delayHours = end && firstEta90 ? Math.round((Date.parse(end) - Date.parse(firstEta90)) / HOUR_MS * 10) / 10 : null;

      // One brake a day: the queue chosen first stays until tomorrow, its hours stay current.
      const today = dayKey(nowMs);
      let label = prior?.brake_day === today ? prior.brake_label : null;
      if (!label) {
        let most = 0;
        for (const [queue, h] of hours) if (h > most) { most = h; label = queue; }
      }
      const spent = label ? Math.round((hours.get(label) ?? 0) * 10) / 10 : 0;
      const brake: ForecastBrake | null = label && spent > 0 ? { label, hours: spent } : null;

      const forecast: PlanForecast = {
        projectId: group.projectId, title: group.title, done, total, working, waiting, branches,
        eta90, firstEta90, delayHours, doneAt, errorHours: doneAt ? delayHours : null,
        brake, trends: trendsOf(mine, history, nowMs), computedAt: nowIso, failed: false,
      };
      const payload = JSON.stringify(forecast);
      save.run(group.projectId, group.key, firstEta90, label ? today : null, label, payload, nowIso);
      // A new `computedAt` alone is not news.
      const same = prior && JSON.stringify({ ...(JSON.parse(prior.payload) as PlanForecast), computedAt: nowIso }) === payload;
      if (!same) changed.push(forecast);
      return forecast;
    });
    return results;
  }

  /** Every stored forecast says it is stale; the figures stay the last good ones. */
  function markFailed(error: unknown): void {
    console.warn("[plan-forecast] computation failed", error);
    const rows = db.query(`SELECT project_id AS p, title_key AS k, payload FROM plan_forecasts`).all() as { p: string; k: string; payload: string }[];
    for (const row of rows) {
      const forecast = { ...(JSON.parse(row.payload) as PlanForecast), failed: true };
      db.query(`UPDATE plan_forecasts SET payload = ? WHERE project_id = ? AND title_key = ?`).run(JSON.stringify(forecast), row.p, row.k);
      opts.onChange?.(forecast);
    }
  }

  return {
    pass() {
      try {
        const now = fingerprint();
        if (now === seen) return [];
        const groups = bigCardGroups(db);
        // A big card that is gone takes its row with it.
        const alive = new Set(groups.map((g) => `${g.projectId}\u0000${g.key}`));
        for (const row of db.query(`SELECT project_id AS p, title_key AS k FROM plan_forecasts`).all() as { p: string; k: string }[]) {
          if (!alive.has(`${row.p}\u0000${row.k}`)) db.query(`DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?`).run(row.p, row.k);
        }
        const changed: PlanForecast[] = [];
        db.transaction(() => compute(groups, changed))();
        // Told after the commit: a screen that reads on the push finds the new row.
        for (const forecast of changed) opts.onChange?.(forecast);
        seen = now;
        return changed;
      } catch (error) {
        // `seen` stays: the next round tries again.
        markFailed(error);
        return [];
      }
    },

    read(projectId, title) {
      const key = titleKey(title);
      const row = stored(projectId, key);
      if (row) return JSON.parse(row.payload) as PlanForecast;
      const group = bigCardGroups(db, projectId).find((g) => g.key === key);
      if (!group) return null;
      try {
        const changed: PlanForecast[] = [];
        const [forecast] = compute([group], changed);
        for (const f of changed) opts.onChange?.(f);
        return forecast!;
      } catch (error) {
        console.warn("[plan-forecast] computation failed", error);
        return {
          projectId, title: group.title, done: 0, total: 0, working: 0, waiting: 0, branches: [],
          eta90: null, firstEta90: null, delayHours: null, doneAt: null, errorHours: null, brake: null,
          trends: { closedPerDay: [], lifeHours: [], bounceShare: [] }, computedAt: new Date(clock()).toISOString(), failed: true,
        };
      }
    },
  };
}
