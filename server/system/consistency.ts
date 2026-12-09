/**
 * The three consistency checks of the system health list, as pure functions:
 * they take rows already read and say what disagrees. The reads live in
 * `consistency-read.ts`; the sentences and destinations in `health.ts`.
 *
 *  - projects: two live projects that are the same one, and sidebar pins that
 *    point at nothing or at an archived project;
 *  - notifications: unseen notifications nobody can clear;
 *  - rework: how often the server itself sent a card back in the last day.
 */
import { RED_BOUNCE_NOTE } from "../services/red-bounce";
import { DELIVERY_STOPPED_NOTE, HEAVY_FOUND_LATE_NOTE, MERGED_GATE_RED_NOTE, REALIGN_FAILED_NOTE, SERVER_RESTART_NOTE } from "../services/rework-notes";

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  archived: boolean;
}

export interface ProjectIssue {
  kind: "duplicate-path" | "duplicate-name" | "pin-orphan" | "pin-archived";
  /** What to show: a project name, or the pinned path of a pin with no project. */
  label: string;
  /** Stable key of the thing: a project id, or the pin itself. */
  ref: string;
}

const PIN_PREFIX = "project:";
const trimSlashes = (path: string): string => path.replace(/\/+$/, "");

/**
 * Among the live projects, one issue per project that repeats an earlier path
 * (trailing slash and case ignored) or name (case ignored). A pin is the
 * `project:<path>` entry of the sidebar state: it must point at a live project.
 */
export function projectIssues(projects: readonly ProjectRow[], pinnedItems: readonly string[]): ProjectIssue[] {
  const issues: ProjectIssue[] = [];
  const paths = new Set<string>();
  const names = new Set<string>();
  for (const p of projects) {
    if (p.archived) continue;
    const path = trimSlashes(p.path).toLowerCase();
    const name = p.name.toLowerCase();
    if (paths.has(path)) issues.push({ kind: "duplicate-path", label: p.name, ref: p.id });
    if (names.has(name)) issues.push({ kind: "duplicate-name", label: p.name, ref: p.id });
    paths.add(path);
    names.add(name);
  }
  // A path with a live project and an archived one (a project made again) is pinned to the live one.
  const byPath = new Map<string, ProjectRow>();
  for (const p of projects) {
    const path = trimSlashes(p.path);
    const known = byPath.get(path);
    if (!known || known.archived) byPath.set(path, p);
  }
  for (const pin of pinnedItems) {
    if (typeof pin !== "string" || !pin.startsWith(PIN_PREFIX)) continue;
    const path = trimSlashes(pin.slice(PIN_PREFIX.length));
    const project = byPath.get(path);
    if (!project) issues.push({ kind: "pin-orphan", label: path, ref: pin });
    else if (project.archived) issues.push({ kind: "pin-archived", label: project.name, ref: pin });
  }
  return issues;
}

export interface NotificationFacts {
  /** The group keys of every unseen notification (`topic:<id>`, `task:<id>`, a row id). */
  unseenKeys: readonly string[];
  topicIds: ReadonlySet<string>;
  /** Targets of the unseen `task-review` notifications that have one. */
  unseenReviewTargets: readonly string[];
  /** The cards in review now. */
  reviewTaskIds: ReadonlySet<string>;
}

export interface NotificationIssues {
  /** Unseen keys on a chat that does not exist: a badge nobody can clear. */
  ghostTopics: string[];
  /** Unseen "ready for review" notifications on a card that is no longer in review. */
  staleReviews: string[];
}

const TOPIC_KEY_PREFIX = "topic:";

/**
 * Not checked: that the unread chats equal the unseen `topic:` keys. They count
 * different things (a message each versus a notification per attention epoch,
 * and a `topic:` key also comes from a question, an error or a terminal), so
 * they differ legitimately.
 */
export function notificationIssues(f: NotificationFacts): NotificationIssues {
  return {
    ghostTopics: f.unseenKeys.filter((k) => k.startsWith(TOPIC_KEY_PREFIX) && !f.topicIds.has(k.slice(TOPIC_KEY_PREFIX.length))),
    staleReviews: f.unseenReviewTargets.filter((id) => !f.reviewTaskIds.has(id)),
  };
}

/** The notes the server writes when it sends work back, each with the words it opens with. */
export const REWORK_CAUSES = [
  { id: "server-restart", prefix: SERVER_RESTART_NOTE, label: "a server restart" },
  { id: "realign-failed", prefix: REALIGN_FAILED_NOTE, label: "a failed merge of main" },
  { id: "gate-red-after-merge", prefix: MERGED_GATE_RED_NOTE, label: "a red gate after merging main" },
  { id: "heavy-found-late", prefix: HEAVY_FOUND_LATE_NOTE, label: "a heavy task found after it started" },
  { id: "checks-red", prefix: RED_BOUNCE_NOTE, label: "red checks" },
  { id: "delivery-stopped", prefix: DELIVERY_STOPPED_NOTE, label: "a delivery stopped by the automatic checks" },
] as const;

export type ReworkCauseId = (typeof REWORK_CAUSES)[number]["id"];

export interface ReworkSummary {
  total: number;
  threshold: number;
  /** The cause with the most notes. */
  top: { id: ReworkCauseId; label: string; count: number };
}

/** `null` while the total stays within the threshold. */
export function reworkSummary(counts: Readonly<Record<ReworkCauseId, number>>, threshold: number): ReworkSummary | null {
  const total = REWORK_CAUSES.reduce((sum, c) => sum + counts[c.id], 0);
  if (total <= threshold) return null;
  const top = REWORK_CAUSES.reduce((best, c) => (counts[c.id] > counts[best.id] ? c : best), REWORK_CAUSES[0]);
  return { total, threshold, top: { id: top.id, label: top.label, count: counts[top.id] } };
}
