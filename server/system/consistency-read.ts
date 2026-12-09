/**
 * Reads the rows the consistency checks (`consistency.ts`) judge. Read-only,
 * and on every call: nothing is kept between two reads.
 */
import type { Database } from "bun:sqlite";
import { unseenSnapshot } from "../db/notification-log";
import { notificationIssues, projectIssues, REWORK_CAUSES, reworkSummary, type NotificationIssues, type ProjectIssue, type ReworkCauseId, type ReworkSummary } from "./consistency";

export interface ConsistencyInput {
  projectIssues: ProjectIssue[];
  notificationIssues: NotificationIssues;
  rework: ReworkSummary | null;
}

/** The window the rework is counted over. */
export const REWORK_WINDOW_MS = 24 * 60 * 60 * 1000;

function pinnedItems(db: Database): string[] {
  const row = db.query("SELECT value FROM ui_state WHERE key = 'sidebar-state'").get() as { value?: string } | null;
  if (!row?.value) return [];
  try {
    const state = JSON.parse(row.value) as { pinnedItems?: unknown };
    return Array.isArray(state.pinnedItems) ? state.pinnedItems.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function reworkCounts(db: Database, since: string): Record<ReworkCauseId, number> {
  const counts = {} as Record<ReworkCauseId, number>;
  for (const cause of REWORK_CAUSES) {
    // `substr` and not LIKE: the match is exact and case-sensitive, and `%` or `_` in a note mean nothing.
    const row = db
      .query("SELECT COUNT(*) AS n FROM task_comments WHERE created_at > ? AND substr(content, 1, ?) = ?")
      .get(since, [...cause.prefix].length, cause.prefix) as { n: number };
    counts[cause.id] = row.n;
  }
  return counts;
}

/** Sent-back notes in the window above which the rework is a problem. */
export const REWORK_ALERT_THRESHOLD = 15;

export function readConsistency(db: Database, reworkThreshold = REWORK_ALERT_THRESHOLD, now = Date.now()): ConsistencyInput {
  const projects = (db.query("SELECT id, name, path, archived FROM projects").all() as Array<{ id: string; name: string; path: string; archived: number }>)
    .map((p) => ({ id: p.id, name: p.name, path: p.path, archived: p.archived !== 0 }));
  const ids = (sql: string): Set<string> => new Set((db.query(sql).all() as Array<{ id: string }>).map((r) => r.id));
  const reviewTargets = db
    .query("SELECT target_id AS id FROM notification_log WHERE seen_at IS NULL AND kind = 'task-review' AND target_id IS NOT NULL")
    .all() as Array<{ id: string }>;
  return {
    projectIssues: projectIssues(projects, pinnedItems(db)),
    notificationIssues: notificationIssues({
      unseenKeys: unseenSnapshot(db).unseenKeys,
      topicIds: ids("SELECT id FROM topics"),
      unseenReviewTargets: reviewTargets.map((r) => r.id),
      reviewTaskIds: ids("SELECT id FROM tasks WHERE status = 'review' AND archived = 0"),
    }),
    rework: reworkSummary(reworkCounts(db, new Date(now - REWORK_WINDOW_MS).toISOString()), reworkThreshold),
  };
}
