/**
 * THE CARD'S STATE, WRITTEN TO THE ATTENTION STORE BY THE TASK SERVICE
 * (notifications-redesign, T14, T15).
 *
 * A card in review or parked waits on the person: it is `needs-you` on its
 * subject `task:<id>`. The task service writes the card's status in some
 * twenty places, most of them raw SQL; rather than a call next to each, the
 * methods that can move a card are wrapped here, and after each one the card
 * is read back from its row and handed to `setCard`. The store decides the
 * epoch, the announce and the row.
 */
import type { Database } from "bun:sqlite";
import { setCard } from "./store";
import { isBoardMuted } from "../lib/muted-projects";
import { keptStatement } from "../db/kept-statement";
import { taskSubject } from "../../shared/attention";
import { isThreadSpeech, PARKED_WAITED_OUT, pendingQuestion } from "../../shared/board";
import { cardWaitsOnPerson } from "../../shared/review-place-field";
import { threadRowOf, type ThreadRow } from "../services/tasks/review-facts";
import type { TaskService } from "../services/tasks";

/**
 * The service methods that can move a card in or out of review or its park.
 * Each is followed by the card's state written to the attention store, read
 * back from the row: the store decides the epoch, the announce and the row
 * (notifications-redesign, T14, T15). A new method that moves a card belongs
 * here, or its card keeps the state it had.
 */
const CARD_MOVING_METHODS: ReadonlyArray<keyof TaskService> = [
  "create", "update", "reviewDecision", "merge", "archive", "restore", "moveToProject", "claim", "release", "overflowToMachine",
  "deferForWait", "deliverToReviewBySystem", "askParkedChildren", "sweepParkedChildren", "waitedOutIfCapped",
  "sweepWaitedOut", "sweepUnresolvedProjectParked", "resolveParkedChildren", "setDispatchState", "settleLanded", "bindTopic",
  // What a review card says of itself also turns on its checks, its thread, its labels and its place in the merge queue.
  "recordChecks", "clearChecksCommit", "clearStaleChecksRuns", "addComment", "setLabels", "setLandIntent",
  // A question asked while the agent works, its answer, its withdrawal.
  "questionsChanged", "mirrorQuestions",
];

/** The last word is almost always among the newest few; a longer tail of quiet lines costs one more read. */
const THREAD_PAGE = 20;

export function withCardAttention(db: Database, service: TaskService, commentAsksHuman: (content: string | null | undefined) => boolean): TaskService {
  // Prepared on first use: a service built on a stand-in database (route tests)
  // must not fail at construction for a write it never makes.
  const descendantsSql =
    `WITH RECURSIVE descendants(id) AS (
       SELECT id FROM tasks WHERE id = ?
       UNION ALL
       SELECT t.id FROM tasks t JOIN descendants s ON t.parent_task_id = s.id
     )
     SELECT id FROM descendants`;
  const readSql = "SELECT text, project_id, status, dispatch_state, dispatch_error, archived, review_at, updated_at FROM tasks WHERE id = ?";
  // The workflow column (migration 20261030225403), read only where it exists:
  // a card in the CI column waits on the integration queue, not on a person, so
  // it is not announced (`waitOnPerson`). A schema without the column has no stages.
  let readSqlCache: string | null = null;
  const cardSql = (): string => {
    if (readSqlCache) return readSqlCache;
    let hasStage = false;
    try { hasStage = (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some((c) => c.name === "stage"); } catch { /* no table: the plain read */ }
    readSqlCache = hasStage ? readSql.replace(" FROM tasks", ", stage FROM tasks") : readSql;
    return readSqlCache;
  };
  /**
   * The end of the thread, newest first, down to the first loud word that is not a delivery: `pendingQuestion` and
   * the last word both stop there. `addComment` passes through here, and the whole thread cost 20 ms at 500 rows.
   */
  function threadEnd(taskId: string): ThreadRow[] {
    const end: ThreadRow[] = [];
    const newest = keptStatement(db, "SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?");
    for (let from = 0; ; from += THREAD_PAGE) {
      const page = newest.all(taskId, THREAD_PAGE, from) as Record<string, unknown>[];
      for (const raw of page) {
        const row = threadRowOf(raw);
        if (!isThreadSpeech(row)) continue;
        end.push(row);
        if (!row.quiet && row.kind !== "delivery") return end.reverse();
      }
      if (page.length < THREAD_PAGE) return end.reverse();
    }
  }
  /**
   * The words of the card's announce (PUSH-04): its title and project, and for
   * a review its pending question, whose options become the buttons, and
   * whether the agent's last word ASKS (`commentAsksHuman`), which picks the
   * title. Best-effort: a banner without buttons beats no banner.
   */
  function words(taskId: string, row: { text: string | null; project_id: string; dispatch_state: string | null }, review: boolean) {
    let question: unknown = null;
    let isAsk: boolean | null = null;
    if (review) {
      try {
        const speech = threadEnd(taskId);
        question = pendingQuestion(speech);
        isAsk = commentAsksHuman(speech[speech.length - 1]?.content);
      } catch { question = null; isAsk = null; }
    }
    const parkState = row.dispatch_state === "blocked" ? "blocked" : row.dispatch_state === PARKED_WAITED_OUT ? "waited_out" : "failed";
    // Best-effort too: a schema without projects mutes nothing.
    let silenced = false;
    try { silenced = isBoardMuted(db, row.project_id); } catch { /* a notice too many beats a lost one */ }
    return { name: row.text || null, silenced, projectId: row.project_id, question, isAsk, parkState };
  }
  function asksNow(taskId: string): boolean {
    try { return !!keptStatement(db, "SELECT 1 FROM open_questions WHERE task_id = ? AND status = 'open' LIMIT 1").get(taskId); }
    catch { return false; } // a reduced schema has no questions
  }
  function sync(taskId: string): void {
    try {
      const row = keptStatement(db, cardSql()).get(taskId) as { text: string | null; project_id: string; status: string; dispatch_state: string | null; dispatch_error: string | null; archived: number; review_at: string | null; updated_at: string; stage?: string | null } | null;
      const subject = taskSubject(taskId);
      if (!row || row.archived) { setCard(subject, null); return; }
      // WHO WAITS FOR A PERSON IS NOT DECIDED HERE: the card's own field says it (`cardWaitsOnPerson`),
      // computed by the service over the whole card. A review a scheduled reviewer still holds, and a park
      // whose cause is a machine, are not announced.
      // Only a review, a park and a card that asks while it works can wait: any other card is not read at all.
      const asks = asksNow(taskId);
      const task = row.status === "review" || row.status === "backlog" || asks ? service.cardsByIds([taskId])[0] : undefined;
      const waits = task && cardWaitsOnPerson(task);
      if (row.status === "review" && waits) { setCard(subject, { status: "review", since: row.review_at ?? row.updated_at, words: words(taskId, row, true) }); return; }
      if (row.status === "backlog" && task?.waitOnPerson?.reason === "parked") {
        setCard(subject, { status: "parked", since: row.updated_at, detail: row.dispatch_error, words: words(taskId, row, false) });
        return;
      }
      const question = task?.openQuestions?.[0];
      if (question) {
        // The first question gives the date and the words: a second one is the same card still asking.
        setCard(subject, { status: "question", since: question.createdAt, detail: question.question, words: words(taskId, row, false) });
        return;
      }
      setCard(subject, null);
    } catch (err) {
      console.warn(`[tasks] attention of ${taskId} failed:`, (err as Error)?.message || err);
    }
  }
  function idsOf(value: unknown, out: Set<string>): void {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const v of value) idsOf(v, out); return; }
    const v = value as { id?: unknown; taskId?: unknown; intoTaskId?: unknown; taskIds?: unknown; task?: unknown; children?: unknown; status?: unknown };
    if (typeof v.taskId === "string") out.add(v.taskId);
    if (typeof v.intoTaskId === "string") out.add(v.intoTaskId);
    if (Array.isArray(v.taskIds)) for (const id of v.taskIds) if (typeof id === "string") out.add(id);
    if (typeof v.id === "string" && typeof v.status === "string") out.add(v.id);
    if (v.task) idsOf(v.task, out);
    if (v.children) idsOf(v.children, out);
  }
  const target = service as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of CARD_MOVING_METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = function (this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args);
      const ids = new Set<string>();
      idsOf(args[0], ids);
      idsOf(result, ids);
      if ((name === "clearChecksCommit" || name === "questionsChanged") && typeof args[0] === "string") ids.add(args[0]);
      if (name === "clearStaleChecksRuns") for (const id of result as string[]) ids.add(id);
      // Archiving a parent archives its descendants: every card in it leaves
      // its wait. A new session of a parent (`bindTopic`) puts the steps of
      // the old one back in todo, out of review and out of their park.
      if (name === "archive" || name === "merge" || name === "restore" || name === "bindTopic") {
        for (const id of [...ids]) { try { for (const r of db.query(descendantsSql).all(id) as Array<{ id: string }>) ids.add(r.id); } catch { /* no table to walk */ } }
      }
      for (const id of ids) sync(id);
      return result;
    };
  }
  return service;
}
