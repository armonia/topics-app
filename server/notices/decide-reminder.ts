/**
 * «Decide» rings again while a question waits (NOTIF-ROUTE-07). The open
 * questions are the attention store's own; only the time of each person's last
 * round is kept here, in the database, so a restart neither starts over nor
 * rings in a burst. A ring is a sound alone: no banner, no push.
 */
import type { Database } from "bun:sqlite";
import { taskIdOfSubject, topicIdOfSubject } from "../../shared/attention";
import { projectIdForPath } from "../../shared/board-base";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { readMutedProjects } from "../lib/muted-projects";
import { quietSkip } from "../lib/quiet-mode";
import { isTopicSilenced, type SilenceableTopic } from "../push-triggers";
import { readNoticePreference } from "./preferences";
import { routeNotice } from "./routing";

/** A question rings for one hour from its first announce, then no more. */
const DECIDE_CAP_MS = 60 * 60_000;
const TICK_MS = 5_000;
/** A round this late or less keeps its planned time, so the ticks add no drift. */
const ON_TIME_MS = 2 * TICK_MS;

export interface DecideReminderDeps {
  db: Database;
  now?: () => number;
  /** `openQuestions` of the attention store. */
  questions: () => { subject: string; askedAt: string }[];
  topicOf: (topicId: string) => SilenceableTopic | null | undefined;
  sendToPerson: (personId: string, message: OutboundMessage) => unknown;
}

/** Muted chat or project, read now. A card has no chat of its own: its project decides. */
function isSilenced(deps: DecideReminderDeps, subject: string, muted: string[]): boolean {
  const topicId = topicIdOfSubject(subject);
  if (topicId) return isTopicSilenced(deps.topicOf(topicId), muted);
  const taskId = taskIdOfSubject(subject);
  if (!taskId || muted.length === 0) return false;
  const card = deps.db.query("SELECT t.project_id AS id, p.path AS path FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?")
    .get(taskId) as { id: string | null; path: string | null } | null;
  return !!card && muted.some((path) => path === card.path || projectIdForPath(path) === card.id);
}

/** One look: at most one ring per person, whatever the number of open questions. */
export function ringOpenDecisions(deps: DecideReminderDeps): void {
  const people = deps.db.query("SELECT person_id FROM notice_preferences WHERE type = 'decide' AND sound_again_min IS NOT NULL").all() as { person_id: string }[];
  if (people.length === 0) return;
  const now = deps.now?.() ?? Date.now();
  const muted = readMutedProjects(deps.db);
  const open = deps.questions()
    .map((q) => ({ subject: q.subject, askedAt: Date.parse(q.askedAt) }))
    .filter((q) => now - q.askedAt <= DECIDE_CAP_MS + ON_TIME_MS && !isSilenced(deps, q.subject, muted));
  if (open.length === 0) return;
  // The newest question just rang its first notice: the round counts from there.
  const newest = Math.max(...open.map((q) => q.askedAt));
  for (const { person_id: personId } of people) {
    const preference = readNoticePreference(deps.db, personId, "decide");
    const every = preference.sound.againMin;
    if (!every) continue;
    const last = deps.db.query("SELECT rang_at FROM notice_decide_rings WHERE person_id = ?").get(personId) as { rang_at: string } | null;
    const planned = Math.max(newest, last ? Date.parse(last.rang_at) : 0) + every * 60_000;
    if (now < planned) continue;
    const round = now - planned <= ON_TIME_MS ? planned : now;
    if (!open.some((q) => round - q.askedAt <= DECIDE_CAP_MS)) continue;
    // The round is spent even when something keeps it quiet: nothing is made up later.
    deps.db.query("INSERT OR REPLACE INTO notice_decide_rings (person_id, rang_at) VALUES (?, ?)").run(personId, new Date(round).toISOString());
    const { mac, sound } = routeNotice({ type: "decide" }, preference, new Date(now));
    if (mac && sound) deps.sendToPerson(personId, { type: "notice:ring", id: `${personId}@${round}`, sound });
  }
}

/** Started once the boot has read the attention table again. */
export function startDecideReminder(deps: DecideReminderDeps): void {
  if (quietSkip("decide reminder")) return;
  const timer = setInterval(() => {
    try { ringOpenDecisions(deps); } catch (err) { console.warn("[notices] decide reminder failed:", (err as Error)?.message || err); }
  }, TICK_MS);
  timer.unref?.();
}
