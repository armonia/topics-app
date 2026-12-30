/**
 * Attempts, "elsewhere", browser tabs and routed questions: Bun against Rust on
 * twin databases. Results, errors, rows and frames must be equal.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { freshDb } from "../../../server/services/tasks-test-db";
import { createTaskAttemptStore, setAttemptFinishedListener } from "../../../server/services/task-attempts";
import { readElsewhere } from "../../../server/services/task-elsewhere";
import { attachLoginHandleToTaskTab, findTaskTabOwner, parseTaskTabs, persistAgentTaskTab, upsertTaskTab } from "../../../server/services/task-tab-persist";
import { sweepArchivedTaskBrowserState, taskSubtreeIds, teardownArchivedTaskBrowserState } from "../../../server/services/task-tab-teardown";
import * as asks from "../../../server/services/board-ask-routing";
import { boardTaskForSession } from "../../../server/services/agent-census";
import { beginAsk, cancelAsk, hasPendingAsk } from "../../../server/lib/ask-user-bridge";
import { askImagePath } from "../../../shared/ask-images";
import { answersText } from "../../../shared/board";
import { outcomeOf, startRust, twins } from "./harness";

const NOW = "2026-07-09T10:00:00.000Z";
let rust: ReturnType<typeof startRust>;
beforeAll(() => {
  setSystemTime(new Date(NOW));
  rust = startRust();
});
afterAll(() => {
  setSystemTime();
  setAttemptFinishedListener(null);
  rust?.stop();
});

function seed(): Database {
  const db = freshDb();
  db.run("CREATE TABLE IF NOT EXISTS system_chats (topic_id TEXT PRIMARY KEY, kind TEXT, created_at TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS task_no_local_check_reservations (task_id TEXT PRIMARY KEY, reservation_gb REAL)");
  db.run("CREATE TABLE IF NOT EXISTS ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
  db.run("ALTER TABLE machines ADD COLUMN name TEXT");
  db.run("ALTER TABLE machines ADD COLUMN hostname TEXT");
  db.run("INSERT INTO topics (id) VALUES ('topic-aaaa-1111'), ('topic-bbbb-2222')");
  return db;
}

function card(db: Database, id: string, extra: Record<string, string | number | null> = {}) {
  const row = { id, project_id: "p", text: id, status: "todo", created_at: NOW, updated_at: NOW, ...extra };
  const keys = Object.keys(row);
  db.run(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, Object.values(row));
}

describe("attempts", () => {
  test("the whole life of a fan-out", async () => {
    const s = seed();
    card(s, "t1", { status: "in_progress" });
    card(s, "t2", { status: "review" });
    const t = twins(s);
    const store = createTaskAttemptStore(t.bun);
    const finished: string[] = [];
    setAttemptFinishedListener((a) => finished.push(a.id));
    const ids = new Map<string, string>();
    const real = (id: string) => [...ids].find(([, v]) => v === id)?.[0] ?? id;
    const rename = (value: unknown): unknown => {
      let text = JSON.stringify(value);
      for (const [from, to] of ids) text = text.replaceAll(from, to);
      return JSON.parse(text);
    };
    const rustFinished: unknown[] = [];
    const both = async (fn: string, args: Record<string, unknown>, run: () => unknown) => {
      const b = outcomeOf(run);
      const r = await rust.ask({ fn: `runs.attempts.${fn}`, args, db: t.rustPath, now: NOW });
      for (const c of (r.calls ?? []) as Array<{ finished?: string }>) if (c.finished) rustFinished.push(c.finished);
      delete r.calls;
      expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(rename(b) as never);
    };
    for (const [n, idx] of [[1, 1], [2, 2], [3, 3]] as const) {
      const made = store.create({ taskId: "t1", idx, model: idx === 2 ? "claude-x" : null });
      ids.set(made.id, `id-${n}`);
      const r = await rust.ask({ fn: "runs.attempts.create", args: { taskId: "t1", idx, model: made.model }, db: t.rustPath, now: NOW });
      expect(r.ok).toEqual(rename(made) as never);
    }
    await both("create", { taskId: "t1", idx: 1 }, () => store.create({ taskId: "t1", idx: 1 })).catch(() => {});
    await both("bind", { id: "id-1", patch: {} }, () => store.bind(real("id-1"), {}));
    await both("bind", { id: "id-1", patch: { topicId: "tp", branch: "b", worktreeId: null } }, () => store.bind(real("id-1"), { topicId: "tp", branch: "b", worktreeId: null }));
    await both("bind", { id: "nope", patch: { branch: "b" } }, () => store.bind("nope", { branch: "b" }));
    const done = { state: "delivered" as const, commit: "abc", filesChanged: 2, insertions: 3, deletions: 1, summary: "ok", agentMs: 5 };
    await both("finish", { id: "id-1", patch: done }, () => store.finish(real("id-1"), done));
    await both("finish", { id: "nope", patch: done }, () => store.finish("nope", done));
    await both("runningCount", { taskId: "t1" }, () => store.runningCount("t1"));
    await both("select", { taskId: "t2", attemptId: "id-1" }, () => store.select("t2", real("id-1")));
    await both("select", { taskId: "t1", attemptId: "id-2" }, () => store.select("t1", real("id-2")));
    await both("finish", { id: "id-2", patch: { state: "failed", error: "zombie" } }, () => store.finish(real("id-2"), { state: "failed", error: "zombie" }));
    await both("list", { taskId: "t1" }, () => store.list("t1"));
    await both("get", { id: "nope" }, () => store.get("nope"));
    await both("setReservation", { taskId: "t1", gb: 1.5 }, () => store.setNoLocalChecksReservation!("t1", 1.5));
    await both("setReservation", { taskId: "t2", gb: 2 }, () => store.setNoLocalChecksReservation!("t2", 2));
    await both("setReservation", { taskId: "t1", gb: 3.25 }, () => store.setNoLocalChecksReservation!("t1", 3.25));
    await both("getReservation", { taskId: "t1" }, () => store.getNoLocalChecksReservation!("t1"));
    await both("getReservation", { taskId: "zz" }, () => store.getNoLocalChecksReservation!("zz"));
    await both("listReservations", {}, () => store.listNoLocalChecksReservationTaskIds!());
    await both("clearInactive", {}, () => store.clearInactiveNoLocalChecksReservations!());
    await both("setReservation", { taskId: "t1", gb: null }, () => store.setNoLocalChecksReservation!("t1", null));
    expect(rustFinished).toEqual(finished.map((id) => ids.get(id)));
    expect(t.dump("rust")).toEqual(rename(t.dump("bun")) as never);
    await both("clear", { taskId: "t1" }, () => store.clear("t1"));
    expect(t.dump("rust")).toEqual(t.dump("bun"));
    setAttemptFinishedListener(null);
    t.close();
  });
});

test("where an In-progress card with no agent here works", async () => {
  const s = seed();
  s.run("INSERT INTO machines (id, name, hostname, base_url) VALUES ('m1','PC','pc','http://x'), ('m2','Cloud','claude-cloud','http://y'), ('m3','Old','here',NULL)");
  for (const id of ["a", "b", "c", "d", "e", "f", "g"]) card(s, id, { status: "in_progress" });
  s.run("INSERT INTO task_comments (id, task_id, content, created_at) VALUES ('1','d','see https://claude.ai/code/session_old', '2026-01-01'), ('2','d','now http://claude.ai/code/session_New_1 ok', '2026-02-01'), ('3','e','claude.ai/code/session_', '2026-02-01')");
  const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: "in_progress", ...extra });
  const rows = [
    row("a", { machine_id: "m1" }), row("b", { machine_id: "m2" }), row("c", { machine_id: "m3", output_url: "https://github.com/o/r/pull/12" }),
    row("d"), row("e", { output_url: "https://example.com/pull/1" }), row("f", { parent_task_id: "a", output_url: "https://github.com/o/r/pull/1" }),
    row("g", { assigned_to: "user", machine_id: "m1" }), row("h", { status: "todo", machine_id: "m1" }),
  ];
  const t = twins(s);
  const bun = outcomeOf(() => Object.fromEntries(readElsewhere(t.bun, rows)));
  const r = await rust.ask({ fn: "runs.elsewhere", args: { rows }, db: t.rustPath });
  delete r.calls;
  expect(r).toEqual(bun);
  expect(Object.keys(r.ok as object).sort()).toEqual(["a", "b", "c", "d"]);
  t.close();
});

test("browser tabs: parse, upsert, persist, login handle, teardown, sweep", async () => {
  const s = seed();
  card(s, "root");
  card(s, "child", { parent_task_id: "root" });
  card(s, "gone", { archived: 1 });
  card(s, "live");
  s.run("INSERT INTO ui_state VALUES ('other','{}',1,7,'x'), ('task-browser-tabs:gone','{\"tabs\":[{\"contextId\":\"g1\"}]}',2,8,'x'), ('task-browser-layout:ghost','{}',2,9,'x'), ('task-browser-tabs:child','not json',2,10,'x')");
  const t = twins(s);
  const frames: unknown[] = [];
  const rustFrames: unknown[] = [];
  const destroyed: string[] = [];
  const rustDestroyed: string[] = [];
  const broadcast = (f: unknown) => frames.push(JSON.parse(JSON.stringify(f)));
  const deps = { db: t.bun, broadcastToAll: broadcast, destroyContext: (id: string) => void destroyed.push(id) };
  const both = async (fn: string, args: Record<string, unknown>, run: () => unknown) => {
    const b = outcomeOf(run);
    const r = await rust.ask({ fn: `runs.tabs.${fn}`, args, db: t.rustPath });
    for (const c of (r.calls ?? []) as Array<{ broadcast?: unknown; destroy?: string }>) {
      if (c.broadcast) rustFrames.push(c.broadcast);
      if (c.destroy) rustDestroyed.push(c.destroy);
    }
    delete r.calls;
    expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(b);
  };

  const raws: unknown[] = [
    null, 3, "x", {}, { tabs: 1 },
    { tabs: [null, { contextId: "" }, { contextId: "a", seq: 4, url: 2, parked: "yes", titleSource: "no", loginHandle: "" }, { contextId: "b" }], activeContextId: "zz", nextSeq: 1 },
    { tabs: [{ contextId: "a", url: "u", title: "t", seq: 1.5, parked: true, titleSource: "user", loginHandle: "h" }], activeContextId: "a", nextSeq: 9 },
  ];
  for (const raw of raws) await both("parse", { raw }, () => parseTaskTabs(raw));
  const state = parseTaskTabs(raws[6]);
  for (const [contextId, url, title, source] of [["a", "", "new", "auto"], ["a", "v", "new", "user"], ["c", "w", "", "auto"], ["c", "w", "n", "agent"]] as const) {
    await both("upsert", { state, contextId, url, title, source }, () => parseTaskTabs(upsertTaskTab(state, contextId, url, title, source)));
  }
  for (const args of [
    ["root", "ctx-1", "http://a", ""], ["root", "ctx-1", "http://a", ""], ["root", "ctx-2", "http://b", "Named"], ["root", "ctx-2", "", "Other"],
    ["child", "ctx-3", "http://c", "città"], ["", "x", "u", ""], ["root", "", "u", ""],
  ] as const) {
    const [taskId, contextId, url, title] = args;
    await both("persist", { taskId, contextId, url, title }, () => persistAgentTaskTab(t.bun, broadcast, taskId, contextId, url, title));
  }
  for (const [contextId, handle] of [["ctx-2_ws", "h1"], ["ctx-2", "h1"], ["nope", "h"], ["", "h"], ["ctx-1", ""]] as const) {
    await both("attachLogin", { contextId, handle }, () => attachLoginHandleToTaskTab(t.bun, broadcast, contextId, handle));
  }
  for (const contextId of ["ctx-2_ws", "ctx-1", "ctx", ""]) await both("owner", { contextId }, () => findTaskTabOwner(t.bun, contextId));
  for (const taskId of ["root", "nope", ""]) await both("subtree", { taskId }, () => taskSubtreeIds(t.bun, taskId));
  await both("sweep", { live: false }, () => sweepArchivedTaskBrowserState({ db: t.bun }));
  await both("teardown", { taskId: "root" }, () => teardownArchivedTaskBrowserState(deps, "root"));
  await both("teardown", { taskId: "root" }, () => teardownArchivedTaskBrowserState(deps, "root"));
  await both("teardown", { taskId: "" }, () => teardownArchivedTaskBrowserState(deps, ""));
  const noClock = (d: Record<string, unknown[]>) => d.ui_state!.map((r) => ({ ...(r as object), updated_at: "" }));
  expect(noClock(t.dump("rust"))).toEqual(noClock(t.dump("bun")));
  expect(rustFrames).toEqual(frames);
  expect(rustDestroyed).toEqual(destroyed);
  t.close();
});

test("a question asked inside a card goes to its thread, one at a time", async () => {
  const s = seed();
  s.run("INSERT INTO topics (id) VALUES ('askaaaaa-1'), ('askbbbbb-2')");
  card(s, "q1", { assigned_topic_id: "askaaaaa-1", status: "in_progress" });
  s.run("INSERT INTO terminal_sessions (id, name, cwd, created_at, parent_session_key) VALUES ('child-1', 'n', '/', 'x', 'topic:askaaaaa')");
  const t = twins(s);
  asks._resetRoutedAsks();
  const A = "topic:askaaaaa";
  const C = "child-1";
  const owners = Object.fromEntries([A, C, "topic:none"].flatMap((k) => {
    const o = boardTaskForSession(t.bun, k);
    return o ? [[k, o]] : [];
  }));
  expect(Object.keys(owners)).toEqual([A, C]);
  let made: unknown[] = [];
  let n = 0;
  const pending = new Set<string>();
  const deps = {
    db: t.bun,
    comment: (args: unknown) => {
      made.push({ comment: JSON.parse(JSON.stringify(args)) });
      return `c-${n}`;
    },
    deliver: (sessionKey: string, answers: Record<string, string>) => {
      made.push({ deliver: [sessionKey, answers] });
      return true;
    },
  };
  const both = async (fn: string, args: Record<string, unknown>, run: () => unknown) => {
    n += 1;
    made = [];
    const isPending = [...pending].filter((k) => hasPendingAsk(k));
    const b = outcomeOf(run);
    const bunCancelled = isPending.filter((k) => !hasPendingAsk(k));
    const r = await rust.ask({
      fn: `runs.ask.${fn}`, args, db: t.rustPath,
      answers: { owners, pending: isPending, commentId: `c-${n}`, nowMs: Date.now(), imagePaths: { "/tmp/a.png": askImagePath("/tmp/a.png"), "b.png": askImagePath("b.png") } },
    });
    const calls = (r.calls ?? []) as Array<{ cancel?: string[] }>;
    delete r.calls;
    expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(b);
    expect(calls.filter((c) => !c.cancel)).toEqual(made as never);
    expect(calls.flatMap((c) => (c.cancel ? [c.cancel[0]!] : []))).toEqual(bunCancelled);
  };
  const open = (key: string) => {
    beginAsk(key);
    pending.add(key);
  };
  const route = (sessionKey: string, questions: unknown[]) => both("route", { sessionKey, questions }, () => asks.routeAskToTaskThread(deps, { sessionKey, questions: questions as never }));
  const q = (question: string, extra: object = {}) => [{ question, options: ["Conferma", { label: " No " }, { label: "" }, 3], ...extra }];
  open(A);
  await route("topic:none", q("x"));
  await route(A, []);
  await route(A, [{ question: "  " }]);
  await route(A, q("First?", { key: "k1" }));
  await route(A, q("First?", { key: "k1" }));
  await both("pending", { taskId: "q1" }, () => asks.pendingRoutedAsk("q1"));
  await both("isConfirmation", { taskId: "q1" }, () => asks.routedAskIsConfirmation("q1"));
  await route(C, q("Second?", { class: "technical" }));
  await route(A, q("Another of mine?"));
  await both("answer", { taskId: "q1", text: "yes", askId: "c-999" }, () => asks.answerRoutedAsk(deps, "q1", "yes", { askId: "c-999" }));
  setSystemTime(new Date(Date.parse(NOW) + 200_000));
  open(C);
  await route(C, q("Pictures?", { header: "h", class: "money", images: ["/tmp/a.png", " "], options: [{ label: "One", image: "b.png" }, { label: "Two", image: "/tmp/a.png" }] }));
  await both("answer", { taskId: "q1", text: "  One  " }, () => asks.answerRoutedAsk(deps, "q1", "  One  "));
  await both("answer", { taskId: "q1", text: "again" }, () => asks.answerRoutedAsk(deps, "q1", "again"));
  // Two questions in one ask: a block each, one row, and every answer under its own key.
  open(C);
  const two = [
    { question: "What time?\nIn the evening?", options: [{ label: "At 18", description: "the  night\nbefore ```", recommended: true, image: "b.png" }, { label: "At 9 (Recommended)", description: "same day" }, "Never"] },
    { question: "New ones too?", class: "people", images: ["/tmp/a.png"], options: ["Yes", { label: "No", recommended: false }] },
  ];
  const said = (first: string, second: string) => answersText([{ question: "What time?", answer: first }, { question: "New ones too?", answer: second }]);
  await route(C, two);
  await route(C, two);
  const both18 = said("At 18 (the night before) (consigliata)", "Only\n\nsome"); // allow-italian: the word the thread prints
  await both("answer", { taskId: "q1", text: both18 }, () => asks.answerRoutedAsk(deps, "q1", both18));
  await route(C, two);
  await both("answer", { taskId: "q1", text: "as you like" }, () => asks.answerRoutedAsk(deps, "q1", "as you like"));
  await route(C, two.slice(0, 1));
  await both("answer", { taskId: "q1", text: "At 9 (same day) (consigliata)" }, () => asks.answerRoutedAsk(deps, "q1", "At 9 (same day) (consigliata)")); // allow-italian: the word the thread prints
  open(A);
  await route(A, q("Closed?", { class: "visual" }));
  await both("close", { askId: `c-${n}`, line: asks.ENDED_LINE }, () => asks.closeRoutedAsk(deps, `c-${n - 1}`, asks.ENDED_LINE));
  await route(A, q("Empty answer?"));
  await both("answer", { taskId: "q1", text: " " }, () => asks.answerRoutedAsk(deps, "q1", " "));
  await route(A, q("Cleared?"));
  await both("clear", { askId: `c-${n}` }, () => asks.clearRoutedAsk(`c-${n - 1}`));
  await both("pending", { taskId: "q1" }, () => asks.pendingRoutedAsk("q1"));
  cancelAsk(A);
  cancelAsk(C);
  setSystemTime(new Date(NOW));
  t.close();
});
