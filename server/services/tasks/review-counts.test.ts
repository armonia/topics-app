/**
 * One number for the cards in review that wait on a person, whoever counts them: the board tab, the bell, the
 * section «waits on you» and the list of `/api/needs-you`. From a real database, through the server's own list, its
 * attention rows and the feed the client receives, to the functions the client draws with.
 *
 * @covers KANBAN-REVIEW-PLACE-01, HUBBR-06, ATTN-16
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../db";
import { createTaskService } from "../tasks";
import { scheduledReviewCmd } from "../../../shared/land-stops";
import { toFeedTask } from "../../../shared/board-feed";
import { registerReviewSignals } from "./review-signals";
import { collectNeedsYou } from "../../attention/needs-you";
import { attentionBootReader } from "../../attention/boot-reader";
import { configureAttentionStore, listAttentionSnapshots, recomposeAttentionOnBoot, resetAttentionStore } from "../../attention/store";
import { boardLitCards } from "../../../client/src/state/attentionRollups";
import { boardWorkCounts } from "../../../client/src/lib/boardTabCounts";
import { taskWaitsOnPerson } from "../../../client/src/components/Board/boardLanes";
import { NO_HUB, bellLayout } from "../../../client/src/lib/bellGroups";
import type { BoardTask } from "../../../client/src/lib/board";
import { cardCallOf } from "../../../shared/needs-you";

const db = new Database(":memory:");
const say = console.log;
console.log = () => undefined;
try { runMigrations(db, join(import.meta.dir, "../../..")); } finally { console.log = say; }
db.run("PRAGMA foreign_keys = OFF");
db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge, review_checks) VALUES ('merges', 1, ?)", [JSON.stringify([{ name: "unit", cmd: "bun test" }])]);
db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge, review_checks) VALUES ('asks', 0, ?)", [JSON.stringify([{ name: "unit", cmd: "bun test" }])]);
afterAll(() => { resetAttentionStore(); db.close(); });

const SHA = "b".repeat(40);
const svc = createTaskService(db);
const at = (min: number) => new Date(Date.now() - 60 * 60_000 + min * 60_000).toISOString();

function card(id: string, over: Record<string, string | number | null> = {}): void {
  const checks = JSON.stringify([
    { name: "unit", cmd: "bun test", ok: true, code: 0, ms: 1, timedOut: false, tail: "" },
    { name: "review", cmd: scheduledReviewCmd(SHA), ok: true, code: 0, ms: 1, timedOut: false, tail: "" },
  ]);
  const row: Record<string, string | number | null> = {
    id, project_id: "merges", text: id, status: "review", created_at: at(0), updated_at: at(0), review_at: at(10),
    delivery_branch: "topics/x", delivery_commit: SHA, checks_state: "pass", checks_commit: SHA, checks_json: checks, checks_at: at(12), ...over,
  };
  const names = Object.keys(row);
  db.run(`INSERT INTO tasks (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, Object.values(row));
  db.run("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, 'invisibile', 'agent', ?)", [id, at(0)]); // allow-italian: the stored label
}

const says = (taskId: string, content: string) => db.run(
  "INSERT INTO task_comments (id, task_id, author, content, created_at, kind, quiet) VALUES (?, ?, 'agent:1234', ?, ?, 'comment', 0)", [`c-${taskId}`, taskId, content, at(11)]);

/** The four places that count, each with the ids it counts. */
function counted(project: string | null) {
  const tasks = svc.list(project ? { scope: "project", projectId: project } : { scope: "all" });
  resetAttentionStore();
  configureAttentionStore({ db: () => null, sendPush: () => undefined, recordRow: () => null, markRowsSeen: () => 0, graceMs: 0 }, { fresh: true });
  recomposeAttentionOnBoot(attentionBootReader({
    db, loadActiveThread: () => [], getTopicById: () => null, cliHasWork: () => false, commandOwesWake: () => false,
    subagentOwesWake: () => false, dispatchedSubjects: () => [], decode: (v: unknown) => v as string,
  } as unknown as Parameters<typeof attentionBootReader>[0]));
  const rows = new Map(listAttentionSnapshots().map((s) => [s.subject, s]));
  const feed = tasks.map((t) => toFeedTask(t)) as unknown as BoardTask[];
  const bell = bellLayout({ model: { waiting: [], finished: [] }, hub: NO_HUB, cards: feed, now: Date.now() });
  const ids = (list: readonly string[]) => [...list].sort();
  const idOf = (e: { key: string }) => e.key.replace("card:", "");
  const counts = [...bell.top, ...bell.groups.flatMap((g) => g.entries)].map(idOf);
  // What the bell lists without counting it: whoever runs the board sorts it.
  const lists = bell.other.filter((g) => g.key === "sorted" || g.key === "stale").flatMap((g) => g.entries).map(idOf);
  return {
    badge: boardWorkCounts(feed, project).find((c) => c.kind === "needsYou")?.n ?? 0,
    badgeIds: ids(boardLitCards(rows, feed, project).map((c) => c.id)),
    // The rows alone, with no feed read yet: what the tab says in the first frames after a reload.
    rowIds: ids(boardLitCards(rows, null, project).map((c) => c.id)),
    bell: bell.total,
    bellIds: ids([...counts, ...lists]),
    bellCounts: ids(counts),
    onlyYours: ids(feed.filter((t) => t.status === "review" && taskWaitsOnPerson(t) && cardCallOf(t.humanAskClass, null, Date.now()) === "person").map((t) => t.id)),
    section: ids(feed.filter((t) => t.status === "review" && taskWaitsOnPerson(t)).map((t) => t.id)),
    needsYou: ids(collectNeedsYou({ cards: tasks, entries: [], snapshots: [] }).map((r) => r.taskId!)),
  };
}

beforeEach(() => {
  for (const table of ["task_comments", "task_labels", "tasks"]) db.run(`DELETE FROM ${table}`);
  registerReviewSignals(db, { sessionLive: (id) => id === "session-live", checksQueued: () => false, landFell: () => false, mainRed: () => false });
});

function mixedBoard(): void {
  card("money", { human_ask: "May I spend 20 euros?", human_ask_class: "money" });
  card("visual", { human_ask: "Is the header right?", human_ask_class: "visual" });
  card("decision", { human_ask: "Which library?", human_ask_class: "decision" });
  card("technical", { human_ask: "Which parser?", human_ask_class: "technical" });
  card("system", { human_ask: "The checks are red", human_ask_class: "system" });
  card("queued");
  card("offers"); says("offers", "```question\nReady.\n- Landa su main\n```"); // allow-italian: the board's action label
  card("asks-in-thread"); says("asks-in-thread", "```question\nKeep the old name?\n- yes\n- no\n```");
  card("checks-running", { checks_state: "running" });
  card("checks-missing", { checks_state: null, checks_json: null, checks_commit: null, checks_at: null });
  card("run-error", { dispatch_state: "failed", dispatch_error: "it broke" });
  card("agent-on-it", { assigned_topic_id: "live" });
  card("merge-off", { project_id: "asks" });
  card("merge-off-running", { project_id: "asks", checks_state: "running" });
  card("closed", { status: "done" });
  card("in-progress", { status: "in_progress" });
}

describe("the same number everywhere", () => {
  for (const project of ["merges", "asks", null]) {
    test(`board tab, bell, section and /api/needs-you agree on ${project ?? "every board"}`, () => {
      mixedBoard();
      const c = counted(project);
      expect(c.badgeIds).toEqual(c.section);
      expect(c.rowIds).toEqual(c.section);
      expect(c.bellIds).toEqual(c.section);
      expect(c.needsYou).toEqual(c.section);
      // The board's number is all of them; the bell's, the ones nobody else can answer.
      expect(c.badge).toBe(c.section.length);
      expect(c.bellCounts).toEqual(c.onlyYours);
      expect(c.bell).toBe(c.onlyYours.length);
    });
  }

  test("and it is the right one: a technical question, a running check and an offered land wait on nobody", () => {
    mixedBoard();
    const { section } = counted(null);
    for (const id of ["money", "visual", "decision", "asks-in-thread", "checks-missing", "merge-off"]) expect(section).toContain(id);
    for (const id of ["technical", "queued", "offers", "checks-running", "merge-off-running", "closed", "in-progress"]) expect(section).not.toContain(id);
  });
});
