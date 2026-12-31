/**
 * The place of a review card as the server hands it out: one field in the payload, read from the whole thread and
 * from what the running process knows.
 *
 * @covers KANBAN-REVIEW-PLACE-01
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../../scripts/lib/db/db";
import { createTaskService } from "../tasks";
import { scheduledReviewCmd } from "../../../shared/land-stops";
import { registerReviewSignals, type ReviewSignals } from "./review-signals";
import { readReviewPlaces, threadRowOf, type ReviewRow, type ThreadRow } from "./review-facts";

const db = new Database(":memory:");
const say = console.log;
console.log = () => undefined;
try { runMigrations(db, join(import.meta.dir, "../../..")); } finally { console.log = say; }
db.run("PRAGMA foreign_keys = OFF");
db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge, review_checks) VALUES ('p', 1, ?)", [JSON.stringify([{ name: "unit", cmd: "bun test" }])]);
afterAll(() => db.close());

const SHA = "a".repeat(40);
const svc = createTaskService(db);
const at = (min: number) => new Date(Date.now() - 60 * 60_000 + min * 60_000).toISOString();
const QUESTION = "```question\nKeep the old name?\n- yes\n- no\n```";
const APPROVAL = "```question\nReady.\n- Landa su main\n```"; // allow-italian: the board's action label
const NOBODY: ReviewSignals = { sessionLive: () => false, checksQueued: () => false, landFell: () => false, mainRed: () => false };

/** A card nothing holds back: green on its commit, cleared by the reviewer, invisible. */
function card(id: string, over: Record<string, string | number | null> = {}): void {
  const checks = JSON.stringify([
    { name: "unit", cmd: "bun test", ok: true, code: 0, ms: 1, timedOut: false, tail: "" },
    { name: "review", cmd: scheduledReviewCmd(SHA), ok: true, code: 0, ms: 1, timedOut: false, tail: "" },
  ]);
  const row: Record<string, string | number | null> = {
    id, project_id: "p", text: id, status: "review", created_at: at(0), updated_at: at(0), review_at: at(10),
    delivery_branch: "topics/x", delivery_commit: SHA, checks_state: "pass", checks_commit: SHA, checks_json: checks, checks_at: at(12), ...over,
  };
  const names = Object.keys(row);
  db.run(`INSERT INTO tasks (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, Object.values(row));
  db.run("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, 'invisibile', 'agent', ?)", [id, at(0)]);
}

let written = 0;
function says(taskId: string, author: string, content: string, over: { kind?: string; at?: string; quiet?: number; messageId?: string } = {}): void {
  db.run("INSERT INTO task_comments (id, task_id, author, content, created_at, kind, quiet, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [`c${written++}`, taskId, author, content, over.at ?? at(11), over.kind ?? "comment", over.quiet ?? 0, over.messageId ?? null]);
}

const listed = () => svc.list({ scope: "project", projectId: "p" });
const placeOf = (id: string) => listed().find((t) => t.id === id)?.reviewPlace;

beforeEach(() => {
  for (const table of ["task_comments", "task_labels", "tasks"]) db.run(`DELETE FROM ${table}`);
  registerReviewSignals(db, NOBODY);
});

describe("reviewPlace in the card payload", () => {
  test("a card that goes on by itself says where it is, and waits on no one", () => {
    card("t");
    const [t] = listed();
    expect(t!.reviewPlace).toEqual({ section: "moving", at: { key: "board.review.at.queued" }, lands: true });
    expect(t!.waitOnPerson).toBeUndefined();
  });

  test("a question carries its own words as a variable, and both fields say the same", () => {
    card("t");
    says("t", "agent:1234", QUESTION);
    const [t] = listed();
    expect(t!.reviewPlace).toEqual({ section: "you", reason: { key: "board.review.ask.question", vars: { question: "Keep the old name?" } }, lands: true });
    expect(t!.waitOnPerson).toEqual({ reason: "question", detail: "Keep the old name?" });
  });

  test("the single card and the list give the same answer", () => {
    card("t", { checks_state: "fail" });
    says("t", "agent:1234", "done");
    expect(svc.get("t")!.task.reviewPlace).toEqual(placeOf("t")!);
    expect(placeOf("t")).toMatchObject({ section: "moving", at: { key: "board.review.at.checks_red_back" } });
  });

  test("a delivery that offers the land is not a question", () => {
    card("t");
    says("t", "agent:1234", APPROVAL);
    expect(placeOf("t")).toMatchObject({ section: "moving" });
  });

  test("a technical question does not count, one about money does", () => {
    card("technical", { human_ask: "Which parser?", human_ask_class: "technical" });
    card("money", { human_ask: "May I spend 20 euros?", human_ask_class: "money" });
    expect(placeOf("technical")).toMatchObject({ section: "moving" });
    expect(placeOf("money")).toMatchObject({ section: "you", reason: { vars: { question: "May I spend 20 euros?" } } });
  });

  test("absent outside review", () => {
    card("t", { status: "in_progress" });
    expect(placeOf("t")).toBeUndefined();
  });
});

describe("what only the running process knows", () => {
  const withSignal = (over: Partial<ReviewSignals>) => registerReviewSignals(db, { ...NOBODY, ...over });

  test("a red main holds the card without asking anyone, except the card that repairs it", () => {
    card("t");
    card("repair", { claude_task_id: "main-ci-red:p" });
    withSignal({ mainRed: (projectId) => projectId === "p" });
    expect(placeOf("t")).toMatchObject({ at: { key: "board.review.at.main_red" } });
    expect(placeOf("repair")).toMatchObject({ at: { key: "board.review.at.queued" } });
  });

  test("a land that fell is a person's", () => {
    card("t");
    withSignal({ landFell: (c) => c.deliveryCommit === SHA });
    expect(placeOf("t")).toMatchObject({ section: "you", reason: { key: "board.review.ask.land_failed" } });
  });

  test("a card with no checks waits by itself only while a measure is coming", () => {
    card("t", { checks_state: null, checks_json: null, checks_commit: null });
    expect(placeOf("t")).toMatchObject({ reason: { key: "board.review.ask.checks_missing" } });
    withSignal({ checksQueued: (c) => c.id === "t" });
    expect(placeOf("t")).toMatchObject({ at: { key: "board.review.at.checks_queued" } });
  });

  test("an open turn answers the person who wrote", () => {
    card("t", { assigned_topic_id: "12345678-aaaa" });
    says("t", "user", "change the title", { at: at(20) });
    expect(placeOf("t")).toMatchObject({ reason: { key: "board.review.ask.you_wrote" } });
    withSignal({ sessionLive: (key) => key === "topic:12345678" });
    expect(placeOf("t")).toMatchObject({ at: { key: "board.review.at.agent_answering" } });
  });
});

describe("the short reading of a thread", () => {
  test("decides what the whole thread decides, on 400 threads of every shape", () => {
    let seed = 7;
    const pick = <T>(from: readonly T[]): T => from[(seed = (seed * 48271) % 2147483647) % from.length]!;
    for (let i = 0; i < 400; i++) {
      card(`t${i}`, { review_at: pick([at(10), at(14), null]) });
      for (let n = pick([0, 1, 2, 4, 9]); n > 0; n--) {
        says(`t${i}`, pick(["agent:1", "agent:2", "agent", "user", "guest:9", "system", "System", "dispatcher", "verifier", "Ada"]), pick([QUESTION, APPROVAL, "ok", "done"]), {
          kind: pick(["comment", "comment", "delivery", "review-note", "status", "service"]), quiet: pick([0, 0, 0, 1]),
          messageId: pick(["m1", "m2", undefined]), at: at(pick([8, 9, 11, 12, 13, 15])),
        });
      }
    }
    const whole = new Map<string, ThreadRow[]>();
    for (const r of db.query("SELECT * FROM task_comments ORDER BY created_at, rowid").all() as Record<string, unknown>[]) {
      whole.set(r.task_id as string, [...(whole.get(r.task_id as string) ?? []), threadRowOf(r)]);
    }
    const labels = new Map(listed().map((t) => [t.id, [{ label: "invisibile" }]]));
    const expected = readReviewPlaces(db, db.query("SELECT * FROM tasks").all() as ReviewRow[], {
      labels, ownership: new Map(), openChildren: new Map(), ownerNames: [], lastWords: whole, autoMergeBoards: new Set(["p"]),
    });
    const got = listed();
    for (const t of got) expect([t.id, t.reviewPlace]).toEqual([t.id, expected.get(t.id)!.place]);
    expect(new Set(got.map((t) => t.reviewPlace!.section)).size).toBe(2);
  });
});
