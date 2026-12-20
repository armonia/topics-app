/**
 * @covers LOOPLAG-01
 * THE RESTART GATE AND THE LIVE-TURN TICKER DO NOT HOLD THE EVENT LOOP.
 *
 * Measured on the live node (19/12, load 70-81, blocks up to 31 s): `framingSnapshot` re-read the whole card with every
 * comment on each tick of every triaging turn, and `whatIsStillWorking` -> `chatsParkedOnQuestion` decoded two days of
 * message blobs without ever giving the turn back.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chatsParkedOnQuestion, chatsParkedOnQuestionAsync } from "../lib/parked-asks";
import { createTaskService } from "./tasks";
import { freshDb } from "../routes/tasks-test-support";

const BUDGET_MS = 200;

const cpuNowMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

/**
 * The longest stretch the loop did not turn, in two clocks. `wallMs` also counts the time the
 * runner took the core away (a CI box at load 29-110 on 16 cores): it can only grow with load, so
 * it is the right reading for "this DID block". `cpuMs` is the same gap in this process's own CPU
 * time: what the work really held the loop for, whatever else was running. It is the reading for
 * "this did NOT block" - a preempted turn is a loaded machine, not a loop held by the code.
 */
async function blockDuring(work: () => unknown): Promise<{ wallMs: number; cpuMs: number }> {
  let running = true; let wallMs = 0; let cpuMs = 0;
  const probe = (async () => {
    let lastWall = performance.now(); let lastCpu = cpuNowMs();
    while (running) {
      await new Promise<void>((r) => setImmediate(r));
      const wall = performance.now(); const cpu = cpuNowMs();
      wallMs = Math.max(wallMs, wall - lastWall); cpuMs = Math.max(cpuMs, cpu - lastCpu);
      lastWall = wall; lastCpu = cpu;
    }
  })();
  await work();
  running = false; await probe;
  return { wallMs, cpuMs };
}
const maxBlockDuring = async (work: () => unknown) => (await blockDuring(work)).wallMs;
const maxCpuBlockDuring = async (work: () => unknown) => (await blockDuring(work)).cpuMs;

describe("whatIsStillWorking: the parked-question scan", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const toolCalls = (status: string, at: number) => JSON.stringify([{ id: "t", name: "mcp__topics__ask_user_question", status, startedAt: at }]);
  const burn = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* a zstd blob costs this much to decode under load */ } };

  function seeded(): Database {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, tool_calls TEXT, blocks TEXT, partial INTEGER DEFAULT 0, timestamp TEXT)`);
    db.run(`CREATE TABLE topics (session_key TEXT, archived INTEGER)`);
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO messages (id, session_key, tool_calls, timestamp) VALUES (?, ?, ?, ?)`);
    for (let i = 0; i < 1500; i++) insert.run(`m${i}`, `topic:c${i % 40}`, toolCalls("success", now - 3_600_000), iso(now - 3_600_000));
    insert.run("ask", "topic:asker", toolCalls("waiting_for_input", now - 60_000), iso(now - 60_000));
    return db;
  }
  const decode = (v: unknown) => { burn(0.4); return typeof v === "string" ? v : null; };
  const opts = () => ({ now: Date.now(), ttlMs: 86_400_000, fastPathKeys: [] as string[] });

  test("the synchronous pass over a cold cache holds the loop (what the gate used to do)", async () => {
    const db = seeded();
    const block = await maxBlockDuring(async () => { chatsParkedOnQuestion(db, decode, opts()); });
    console.info(`[gate-lag] synchronous pass blocked ${block.toFixed(1)} ms`);
    expect(block).toBeGreaterThan(BUDGET_MS);
  }, 30_000);

  test("the gate's pass gives the turn back and answers the same", async () => {
    const db = seeded();
    let keys: string[] = [];
    const block = await maxCpuBlockDuring(async () => { keys = await chatsParkedOnQuestionAsync(db, decode, opts()); });
    console.info(`[gate-lag] async pass longest block ${block.toFixed(1)} ms`);
    expect(keys).toEqual(["topic:asker"]);
    expect(block).toBeLessThan(BUDGET_MS);
  }, 30_000);

  test("overlapping callers share one walk", async () => {
    const db = seeded();
    const [a, b] = await Promise.all([chatsParkedOnQuestionAsync(db, decode, opts()), chatsParkedOnQuestionAsync(db, decode, opts())]);
    expect(a).toEqual(["topic:asker"]);
    expect(b).toEqual(a);
  }, 30_000);
});

describe("framingSnapshot: the card is not re-read with every comment", () => {
  const COMMENTS = 1500;
  const TICKS = 300; // 4 s ticks of triaging turns, several at once

  function card() {
    const db = freshDb();
    const svc = createTaskService(db);
    const project = (db.prepare("SELECT id FROM projects LIMIT 1").get() as { id: string } | null)?.id ?? "p1";
    const t = svc.create({ projectId: project, text: "a card with a long thread" } as Parameters<typeof svc.create>[0]);
    for (let i = 0; i < COMMENTS; i++) {
      svc.addComment({ taskId: t.id, author: i % 3 === 0 ? "system" : "agent:abcdef12", kind: i % 5 === 0 ? "service" : "comment", content: `step ${i} `.repeat(40) });
    }
    return { svc, id: t.id };
  }
  /** The reading `framingSnapshot` did before: the whole card and every comment. */
  const wholeCard = (svc: ReturnType<typeof createTaskService>, id: string) => {
    const row = svc.get(id)!;
    const words = row.comments.filter((c) => c.author !== "system" && (c.kind ?? "comment") === "comment").length;
    return { text: row.task.text, priorityAuto: row.task.priorityAuto, marks: words + row.children.length };
  };

  test("framingMark says what the whole-card reading said", () => {
    const { svc, id } = card();
    expect(svc.framingMark(id)).toEqual(wholeCard(svc, id));
    expect(svc.framingMark("missing")).toBeNull();
  });

  test(`${TICKS} ticks over a ${COMMENTS}-comment card stay under ${BUDGET_MS} ms, where the whole-card reading did not`, async () => {
    const { svc, id } = card();
    const old = await maxBlockDuring(() => { for (let i = 0; i < TICKS; i++) wholeCard(svc, id); });
    const now = await maxCpuBlockDuring(() => { for (let i = 0; i < TICKS; i++) svc.framingMark(id); });
    console.info(`[gate-lag] framing: whole card ${old.toFixed(1)} ms, counts ${now.toFixed(1)} ms`);
    expect(old).toBeGreaterThan(BUDGET_MS);
    expect(now).toBeLessThan(BUDGET_MS);
  }, 60_000);
});
