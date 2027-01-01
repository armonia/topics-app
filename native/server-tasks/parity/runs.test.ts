/**
 * Attempts, "elsewhere", browser tabs and routed questions: Rust on a database of
 * the real schema, held to what Bun answered on the same rows (recorded in
 * `runs.cases.json`). Results, errors, changed tables and frames must be equal.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askImagePath } from "../../../shared/ask-images";
import { answersText } from "../../../shared/board";
import { migratedDatabase } from "../../chat-schema";
import { recordedCases } from "../../recorded";
import { startRust, twins } from "./harness";

const NOW = "2026-07-09T10:00:00.000Z";
const cases = recordedCases(import.meta.path);
const scratch = mkdtempSync(join(tmpdir(), "runs-parity-"));
let seeds = 0;

type Dump = Record<string, unknown[]>;
/** The tables a run left different from the seed, whole. */
const changed = (after: Dump, before: Dump): Dump =>
  Object.fromEntries(Object.entries(after).filter(([name, rows]) => JSON.stringify(rows) !== JSON.stringify(before[name])));
let rust: ReturnType<typeof startRust>;
beforeAll(() => {
  setSystemTime(new Date(NOW));
  rust = startRust();
});
afterAll(() => {
  setSystemTime();
  rust?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

function seed(): Database {
  const db = migratedDatabase(join(scratch, `seed-${++seeds}.db`));
  db.run("PRAGMA foreign_keys = ON");
  db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('topic-aaaa-1111','a','a','topic:topic-aa', 'x', 'x'), ('topic-bbbb-2222','b','b','topic:topic-bb', 'x', 'x')");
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
    const seeded = t.dump("rust");
    const rustFinished: unknown[] = [];
    const both = async (fn: string, args: Record<string, unknown>) => {
      const b = cases.take(`attempts.${fn} ${JSON.stringify(args)}`);
      const r = await rust.ask({ fn: `runs.attempts.${fn}`, args, db: t.rustPath, now: NOW });
      for (const c of (r.calls ?? []) as Array<{ finished?: string }>) if (c.finished) rustFinished.push(c.finished);
      delete r.calls;
      expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(b as never);
    };
    for (const [n, idx] of [[1, 1], [2, 2], [3, 3]] as const) {
      const model = idx === 2 ? "claude-x" : null;
      const made = cases.take(`attempts.created ${idx}`);
      const r = await rust.ask({ fn: "runs.attempts.create", args: { taskId: "t1", idx, model }, db: t.rustPath, now: NOW });
      expect(r.ok).toEqual(made as never);
    }
    // The one difference: Bun names the SQLite constraint, Rust says "database". Same message.
    const taken = await rust.ask({ fn: "runs.attempts.create", args: { taskId: "t1", idx: 1 }, db: t.rustPath, now: NOW });
    expect(taken.err).toEqual({ code: "database", message: cases.take<{ err: { message: string } }>("attempts.create twice").err.message });
    await both("bind", { id: "id-1", patch: {} });
    await both("bind", { id: "id-1", patch: { topicId: "tp", branch: "b", worktreeId: null } });
    await both("bind", { id: "nope", patch: { branch: "b" } });
    const done = { state: "delivered" as const, commit: "abc", filesChanged: 2, insertions: 3, deletions: 1, summary: "ok", agentMs: 5 };
    await both("finish", { id: "id-1", patch: done });
    await both("finish", { id: "nope", patch: done });
    await both("runningCount", { taskId: "t1" });
    await both("select", { taskId: "t2", attemptId: "id-1" });
    await both("select", { taskId: "t1", attemptId: "id-2" });
    await both("finish", { id: "id-2", patch: { state: "failed", error: "zombie" } });
    await both("list", { taskId: "t1" });
    await both("get", { id: "nope" });
    await both("setReservation", { taskId: "t1", gb: 1.5 });
    await both("setReservation", { taskId: "t2", gb: 2 });
    await both("setReservation", { taskId: "t1", gb: 3.25 });
    await both("getReservation", { taskId: "t1" });
    await both("getReservation", { taskId: "zz" });
    await both("listReservations", {});
    await both("clearInactive", {});
    await both("setReservation", { taskId: "t1", gb: null });
    expect(rustFinished).toEqual(cases.take("attempts finished"));
    expect(changed(t.dump("rust"), seeded)).toEqual(cases.take<Dump>("attempts rows"));
    await both("clear", { taskId: "t1" });
    expect(changed(t.dump("rust"), seeded)).toEqual(cases.take<Dump>("attempts rows after clear"));
    t.close();
  });
});

test("where an In-progress card with no agent here works", async () => {
  const s = seed();
  const machine = (id: string, name: string, hostname: string, url: string | null) =>
    s.run("INSERT INTO machines (id, name, hostname, base_url, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'a', 'p', '1', 'x', 'x', 'x', 'x')", [id, name, hostname, url]);
  machine("m1", "PC", "pc", "http://x");
  machine("m2", "Cloud", "claude-cloud", "http://y");
  machine("m3", "Old", "here", null);
  for (const id of ["a", "b", "c", "d", "e", "f", "g"]) card(s, id, { status: "in_progress" });
  s.run("INSERT INTO task_comments (id, task_id, content, created_at) VALUES ('1','d','see https://claude.ai/code/session_old', '2026-01-01'), ('2','d','now http://claude.ai/code/session_New_1 ok', '2026-02-01'), ('3','e','claude.ai/code/session_', '2026-02-01')");
  const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: "in_progress", ...extra });
  const rows = [
    row("a", { machine_id: "m1" }), row("b", { machine_id: "m2" }), row("c", { machine_id: "m3", output_url: "https://github.com/o/r/pull/12" }),
    row("d"), row("e", { output_url: "https://example.com/pull/1" }), row("f", { parent_task_id: "a", output_url: "https://github.com/o/r/pull/1" }),
    row("g", { assigned_to: "user", machine_id: "m1" }), row("h", { status: "todo", machine_id: "m1" }),
  ];
  const t = twins(s);
  const bun = cases.take("elsewhere");
  const r = await rust.ask({ fn: "runs.elsewhere", args: { rows }, db: t.rustPath });
  delete r.calls;
  expect(r).toEqual(bun as never);
  expect(Object.keys(r.ok as object).sort()).toEqual(["a", "b", "c", "d"]);
  t.close();
});

test("browser tabs: parse, upsert, persist, login handle, teardown, sweep", async () => {
  const s = seed();
  card(s, "root");
  card(s, "child", { parent_task_id: "root" });
  card(s, "gone", { archived: 1 });
  card(s, "live");
  s.run("INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES ('other','{}',1,7,'x'), ('task-browser-tabs:gone','{\"tabs\":[{\"contextId\":\"g1\"}]}',2,8,'x'), ('task-browser-layout:ghost','{}',2,9,'x'), ('task-browser-tabs:child','not json',2,10,'x')");
  const t = twins(s);
  const seeded = t.dump("rust");
  const rustFrames: unknown[] = [];
  const rustDestroyed: string[] = [];
  const both = async (fn: string, args: Record<string, unknown>) => {
    const b = cases.take(`tabs.${fn} ${JSON.stringify(args)}`);
    const r = await rust.ask({ fn: `runs.tabs.${fn}`, args, db: t.rustPath });
    for (const c of (r.calls ?? []) as Array<{ broadcast?: unknown; destroy?: string }>) {
      if (c.broadcast) rustFrames.push(c.broadcast);
      if (c.destroy) rustDestroyed.push(c.destroy);
    }
    delete r.calls;
    expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(b as never);
  };

  const raws: unknown[] = [
    null, 3, "x", {}, { tabs: 1 },
    { tabs: [null, { contextId: "" }, { contextId: "a", seq: 4, url: 2, parked: "yes", titleSource: "no", loginHandle: "" }, { contextId: "b" }], activeContextId: "zz", nextSeq: 1 },
    { tabs: [{ contextId: "a", url: "u", title: "t", seq: 1.5, parked: true, titleSource: "user", loginHandle: "h" }], activeContextId: "a", nextSeq: 9 },
  ];
  for (const raw of raws) await both("parse", { raw });
  const state = cases.take("tabs state");
  for (const [contextId, url, title, source] of [["a", "", "new", "auto"], ["a", "v", "new", "user"], ["c", "w", "", "auto"], ["c", "w", "n", "agent"]] as const) {
    await both("upsert", { state, contextId, url, title, source });
  }
  for (const args of [
    ["root", "ctx-1", "http://a", ""], ["root", "ctx-1", "http://a", ""], ["root", "ctx-2", "http://b", "Named"], ["root", "ctx-2", "", "Other"],
    ["child", "ctx-3", "http://c", "città"], ["", "x", "u", ""], ["root", "", "u", ""],
  ] as const) {
    const [taskId, contextId, url, title] = args;
    await both("persist", { taskId, contextId, url, title });
  }
  for (const [contextId, handle] of [["ctx-2_ws", "h1"], ["ctx-2", "h1"], ["nope", "h"], ["", "h"], ["ctx-1", ""]] as const) {
    await both("attachLogin", { contextId, handle });
  }
  for (const contextId of ["ctx-2_ws", "ctx-1", "ctx", ""]) await both("owner", { contextId });
  for (const taskId of ["root", "nope", ""]) await both("subtree", { taskId });
  await both("sweep", { live: false });
  await both("teardown", { taskId: "root" });
  await both("teardown", { taskId: "root" });
  await both("teardown", { taskId: "" });
  const noClock = (d: Dump) => d.ui_state!.map((r) => ({ ...(r as object), updated_at: "" }));
  expect(noClock(t.dump("rust"))).toEqual(cases.take("tabs rows"));
  expect(Object.keys(changed(t.dump("rust"), seeded))).toEqual(cases.take<string[]>("tabs changed tables"));
  expect(rustFrames).toEqual(cases.take<unknown[]>("tabs frames"));
  expect(rustDestroyed).toEqual(cases.take<string[]>("tabs destroyed"));
  t.close();
});

test("a question asked inside a card goes to its thread, one at a time", async () => {
  const s = seed();
  s.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('askaaaaa-1','a1','a1','topic:askaaaaa','x','x'), ('askbbbbb-2','b2','b2','topic:askbbbbb','x','x')");
  card(s, "q1", { assigned_topic_id: "askaaaaa-1", status: "in_progress" });
  s.run("INSERT INTO terminal_sessions (id, name, cwd, created_at, parent_session_key) VALUES ('child-1', 'n', '/', 'x', 'topic:askaaaaa')");
  const t = twins(s);
  const A = "topic:askaaaaa";
  const C = "child-1";
  const owners = cases.take<Record<string, unknown>>("ask owners");
  expect(Object.keys(owners)).toEqual([A, C]);
  let n = 0;
  type Step = { isPending: string[]; outcome: unknown; cancelled: string[]; made: unknown[] };
  const both = async (fn: string, args: Record<string, unknown>, held: { holdsAnswer?: boolean } = {}) => {
    n += 1;
    // Who was waiting, what Bun answered, whom it cancelled and what it wrote or delivered.
    const bun = cases.take<Step>(`ask.${fn} ${JSON.stringify(args)}`);
    const r = await rust.ask({
      fn: `runs.ask.${fn}`, args, db: t.rustPath,
      answers: { owners, pending: bun.isPending, commentId: `c-${n}`, nowMs: Date.now(), imagePaths: { "/tmp/a.png": askImagePath("/tmp/a.png"), "b.png": askImagePath("b.png") }, ...held },
    });
    const calls = (r.calls ?? []) as Array<{ cancel?: string[] }>;
    delete r.calls;
    expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(bun.outcome as never);
    expect(calls.filter((c) => !c.cancel)).toEqual(bun.made as never);
    expect(calls.flatMap((c) => (c.cancel ? [c.cancel[0]!] : []))).toEqual(bun.cancelled);
  };
  const route = (sessionKey: string, questions: unknown[]) => both("route", { sessionKey, questions });
  const q = (question: string, extra: object = {}) => [{ question, options: ["Conferma", { label: " No " }, { label: "" }, 3], ...extra }];
  const endedLine = cases.take<string>("ask ended line");
  await route("topic:none", q("x"));
  await route(A, []);
  await route(A, [{ question: "  " }]);
  await route(A, q("First?", { key: "k1" }));
  await route(A, q("First?", { key: "k1" }));
  await both("pending", { taskId: "q1" });
  await both("isConfirmation", { taskId: "q1" });
  await route(C, q("Second?", { class: "technical" }));
  await route(A, q("Another of mine?"));
  await both("answer", { taskId: "q1", text: "yes", askId: "c-999" });
  setSystemTime(new Date(Date.parse(NOW) + 200_000));
  await route(C, q("Pictures?", { header: "h", class: "money", images: ["/tmp/a.png", " "], options: [{ label: "One", image: "b.png" }, { label: "Two", image: "/tmp/a.png" }] }));
  await both("answer", { taskId: "q1", text: "  One  " });
  await both("answer", { taskId: "q1", text: "again" });
  // Two questions in one ask: a block each, one row, and every answer under its own key.
  const two = [
    { question: "What time?\nIn the evening?", options: [{ label: "At 18", description: "the  night\nbefore ```", recommended: true, image: "b.png" }, { label: "At 9 (Recommended)", description: "same day" }, "Never"] },
    { question: "New ones too?", class: "people", images: ["/tmp/a.png"], options: ["Yes", { label: "No", recommended: false }] },
  ];
  const said = (first: string, second: string) => answersText([{ question: "What time?", answer: first }, { question: "New ones too?", answer: second }]);
  await route(C, two);
  await route(C, two);
  const both18 = said("At 18 (the night before) (consigliata)", "Only\n\nsome"); // allow-italian: the word the thread prints
  await both("answer", { taskId: "q1", text: both18 });
  // Where the server parts from the recording on purpose: a reply still held for this very
  // question goes out instead of writing it again. The recording is a new row, so this one
  // step is asked with the reply already collected.
  await both("route", { sessionKey: C, questions: two }, { holdsAnswer: false });
  await both("answer", { taskId: "q1", text: "as you like" });
  await route(C, two.slice(0, 1));
  await both("answer", { taskId: "q1", text: "At 9 (same day) (consigliata)" }); // allow-italian: the word the thread prints
  await route(A, q("Closed?", { class: "visual" }));
  await both("close", { askId: `c-${n}`, line: endedLine });
  await route(A, q("Empty answer?"));
  await both("answer", { taskId: "q1", text: " " });
  await route(A, q("Cleared?"));
  await both("clear", { askId: `c-${n}` });
  await both("pending", { taskId: "q1" });
  setSystemTime(new Date(NOW));
  t.close();
});
