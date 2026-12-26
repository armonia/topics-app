/**
 * The `resume` modules of `native/server-chat` against the Bun code, on the same
 * inputs, error cases included.
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 *   bun test ./native/server-chat/parity/resume.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanupStaleSideQuestions, deleteSideQuestion } from "../../../server/lib/side-question";
import { SIDE_QUESTION_TOPIC_PREFIX } from "../../../shared/chat-fork";
import { sweepNativeChatCheckouts } from "../../../server/services/native-chat-sweep";
import { scratchDir } from "../../../server/services/worktree-scratch";
import { approvePersonKey, consumePersonKeyApproval, mayAnnounceEnrollRequest, resetPersonKeyApprovalForTests } from "../../../server/lib/person-key-approval";
import { questionToProse } from "../../../shared/question-prose";
import { parseQuestionBlock } from "../../../shared/board";
import { RESEND_COUNTS_DDL } from "../../../server/db/test-schema";
import * as ripresa from "../../../server/lib/ripresa-boot";
import * as notices from "../../../server/lib/resume-notices";
import * as cancelled from "../../../server/lib/cancelled-notice";
import { ORPHAN_ERRORS } from "../../../server/lib/orphan-tool-sweep";
import { NOT_STEERED_ROW } from "../../../server/lib/steered-row";
import { MACHINE_ROW_SQL } from "../../../shared/prompt-number";
import * as partial from "../../../server/lib/boot-partial-sweep";
import * as stale from "../../../server/lib/stale-stream-sweep";
import { onTurnEnded } from "../../../server/lib/turn-ended";
import * as paint from "../../../server/lib/permission-paint";
import * as bridge from "../../../server/lib/permission-bridge";
import { onHumanHoldChange } from "../../../server/lib/human-hold-events";
import * as decision from "../../../shared/permission-decision";
import * as plan from "../../../server/lib/plan-approval";
import { PLAN_APPROVAL_QUESTION, PLAN_APPROVE_LABEL, PLAN_REJECT_LABEL } from "../../../shared/plan-decision";
import * as asker from "../../../server/lib/question-outlives-asker";
import * as questions from "../../../server/services/open-questions";
import * as answers from "../../../shared/open-questions";
import * as native from "../../../server/lib/boot-native-turns";
import { startDriver } from "./driver";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

let driver: ReturnType<typeof startDriver>;
const root = mkdtempSync(join(tmpdir(), "parity-resume-"));
const quiet = { log: console.log, warn: console.warn };

beforeAll(() => {
  driver = startDriver();
  console.log = () => {};
  console.warn = () => {};
});
afterAll(() => {
  Object.assign(console, quiet);
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

const call = (op: string, args: unknown) => driver.call(`resume.${op}`, args);
/** Through JSON, as the driver sees it: `undefined` members go. */
const plain = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));
const scrub = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
  .replace(/20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>"));

const CAUSES = ["server-shutdown", "watchdog", "wall-clock", "api-unavailable", "broker-died", "rate-limit", "tool-budget", "user", "other", undefined];
const TEXTS = [
  "Turno interrotto: il server si è riavviato.", "⚠️ Turno interrotto: il server si è riavviato mentre lavoravo.",
  partial.RESTART_INTERRUPTED_MARKER, stale.INTERRUPTED_MARKER, notices.UNANSWERED_NOTICE,
  notices.capNotice(4, "l'ultima volta si è interrotto di nuovo"), "API Error: 400", "", "ai-bridge: ack timeout",
];
const tables = () => ({
  interruption: TEXTS.filter((t) => cancelled.eCartelloDiInterruzione(t)),
  restart: TEXTS.filter((t) => cancelled.isRestartNotice(t)),
  resumable: CAUSES.filter((c) => cancelled.isResumableCause(c)),
  outage: CAUSES.filter((c) => cancelled.isOutage(c)),
  outside: CAUSES.filter((c) => cancelled.isOutsideCause(c)),
  cancelled: Object.fromEntries(["watchdog", "wall-clock"].map((c) => [c, cancelled.cancelledNotice({ end: "cancelled", cause: c } as never)])),
  logTitles: [cancelled.USER_ABORT_LOG_TITLE, cancelled.STOP_PRESSED_LOG_TITLE],
});

/** A deterministic generator: the same rows on every run. */
function random(seed: number) {
  let s = seed;
  const next = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  return { next, pick: <T>(list: T[]) => list[Math.floor(next() * list.length)]!, chance: (p: number) => next() < p };
}

const NOW = Date.UTC(2026, 7, 20, 21, 0, 0);

describe("the rule of the resume", () => {
  test("3000 rows give the same verdict", async () => {
    const r = random(7);
    const block = () => r.pick<any>([
      { kind: "text", text: "half" }, { kind: "text", text: "  " }, { kind: "tool", toolCall: { id: "a", status: "success" } },
      { kind: "error", text: r.pick(TEXTS), cause: r.pick(CAUSES) }, { kind: "error", text: r.pick(TEXTS) },
      { kind: "ripreso", attempt: 1 }, { kind: "woken", source: r.pick(["command", "cron"]) },
    ]);
    const rows = Array.from({ length: 3000 }, () => ({
      sessionKey: "topic:x",
      ruolo: r.pick(["assistant", "assistant", "assistant", "user", "system"]),
      blocks: r.chance(0.1) ? null : Array.from({ length: Math.floor(r.next() * 5) }, block),
      timestampMs: NOW - r.pick([0, 10_000, 119_999, 120_000, 120_001, 3_600_000, 86_400_000, 86_400_001]),
      attempts: r.pick([0, 0, 0, 3, 4, 5]),
      streaming: r.chance(0.08), providerBusy: r.chance(0.08), boundToCard: r.chance(0.08), cardLanded: r.chance(0.08),
      cardInProgress: r.chance(0.1), answersMessage: r.chance(0.6), compacted: r.chance(0.08), openQuestion: r.chance(0.05),
      lastTurnEnd: r.chance(0.2) ? { info: { end: r.pick(["cancelled", "end_turn", "error"]), cause: r.pick(["user", "watchdog"]) }, atMs: NOW - r.pick([0, 60_000, 90_000_000]) } : null,
    }));
    const got = await call("verdict", { rows, now: NOW, notices: tables() });
    const expected = rows.map((row) => ripresa.resumeVerdict(row as never, NOW));
    expect(got).toEqual(expected);
    expect(new Set(expected)).toEqual(new Set(["resend", "capped", "no", "unanswered"]));
  });

  test("attempt on the body, continuation note, notices", async () => {
    const bodies = [{ ripresa: true }, { ripresa: false }, { ripresa: 3 }, { ripresa: -1 }, { ripresa: "2" }, {}, null];
    expect(await call("attemptOf", { bodies })).toEqual(bodies.map((b) => ripresa.resumeAttemptOf(b)));
    for (const commands of [[], [{ description: "build", processId: "p1" }, { description: "watch", processId: "p2" }]]) {
      for (const cutBy of ["restart", "error"] as const) {
        expect(await call("note", { commands, cutBy })).toBe(ripresa.restartContinuationNote(commands, cutBy));
      }
    }
    for (const restarted of [true, false]) {
      for (const cause of CAUSES) {
        for (const end of [null, { end: "cancelled", cause }, { end: "error", cause }]) {
          expect(await call("notices", { restarted, cause: cause ?? null, end: plain(end), notices: tables() })).toEqual([
            notices.unansweredNotice({ restarted, lastEnd: end as never }),
            notices.capNotice(4, notices.capLastCut({ restarted, cause })),
          ]);
        }
      }
    }
  });
});

const SCHEMA = `
CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, tool_calls TEXT, partial INTEGER DEFAULT 0,
  timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER DEFAULT 0, end_reason TEXT, latency_ms INTEGER, streamed_at TEXT);
CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, project_path TEXT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT, status TEXT, archived INTEGER DEFAULT 0);
CREATE TABLE task_attempts (id INTEGER PRIMARY KEY, task_id TEXT);
CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, created_at TEXT, kind TEXT);
CREATE TABLE compaction_markers (session_key TEXT, after_message_id TEXT, trigger TEXT);
CREATE TABLE activity_log (session_key TEXT, category TEXT, title TEXT, timestamp TEXT);
CREATE TABLE open_questions (id TEXT PRIMARY KEY, topic_id TEXT, question TEXT, options_json TEXT, status TEXT, created_at TEXT, closed_at TEXT);
`;

/** Two identical databases, one for each side. */
function twins(name: string, fill: (db: Database) => void) {
  const bun = join(root, `${name}-bun.db`);
  const rust = join(root, `${name}-rust.db`);
  const db = new Database(bun, { create: true });
  db.exec(SCHEMA);
  db.exec(RESEND_COUNTS_DDL);
  fill(db);
  db.close();
  copyFileSync(bun, rust);
  return { bun: new Database(bun), rust };
}

function dump(db: Database) {
  const all = (sql: string) => db.query(sql).all();
  return scrub({
    messages: all("SELECT * FROM messages ORDER BY rowid"),
    counts: all("SELECT message_id, session_key, attempts, free_probes FROM resend_counts ORDER BY message_id"),
    comments: all("SELECT task_id, author, content, kind FROM task_comments ORDER BY task_id, content"),
  });
}
const dumpFile = (path: string) => {
  const db = new Database(path);
  try { return dump(db); } finally { db.close(); }
};

const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
let sort = 0;
function row(db: Database, id: string, sk: string, role: string, extra: { content?: string; blocks?: unknown; ago?: number; parent?: string; partial?: number } = {}) {
  db.run("INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    id, sk, role, extra.content ?? `${role} ${id}`, extra.blocks ? JSON.stringify(extra.blocks) : null, extra.partial ?? 0, iso(extra.ago ?? 600_000), ++sort, extra.parent ?? null,
  ]);
}
const cut = (cause?: string, text = "Turno interrotto: il server si è riavviato.") => ({ kind: "error", text, ...(cause ? { cause } : {}) });
const tool = (status: string, error?: string) => ({ kind: "tool", toolCall: { id: `t-${status}`, name: "bash", status, ...(error ? { error } : {}) } });

/** One chat per situation the sweep has to tell apart. */
function scenario(db: Database): string[] {
  const chats: string[] = [];
  const chat = (name: string, fill: (sk: string, user: string) => void) => {
    const sk = `topic:${name}`;
    chats.push(sk);
    const user = `${name}-u`;
    row(db, user, sk, "user", { content: `question of ${name} `, ago: 900_000 });
    fill(sk, user);
  };
  const answer = (name: string, sk: string, user: string, blocks: unknown[], ago = 600_000) => row(db, `${name}-a`, sk, "assistant", { blocks, parent: user, ago });
  chat("resend", (sk, u) => answer("resend", sk, u, [{ kind: "text", text: "half" }, cut("server-shutdown")]));
  chat("worked", (sk, u) => answer("worked", sk, u, [tool("success"), cut("server-shutdown")]));
  chat("errorwork", (sk, u) => answer("errorwork", sk, u, [tool("error", "boom"), cut("watchdog", stale.INTERRUPTED_MARKER)]));
  chat("orphan", (sk, u) => answer("orphan", sk, u, [tool("error", Object.values(ORPHAN_ERRORS)[0] as string), cut("server-shutdown")]));
  chat("answered", (sk, u) => answer("answered", sk, u, [cut("server-shutdown"), { kind: "text", text: "late answer" }]));
  chat("done", (sk, u) => answer("done", sk, u, [{ kind: "text", text: "all good" }]));
  chat("capped", (sk, u) => {
    answer("capped", sk, u, [cut("server-shutdown"), { kind: "ripreso", attempt: 4 }]);
    db.run("INSERT INTO resend_counts (message_id, session_key, attempts, free_probes, updated_at) VALUES (?, ?, 4, 0, '')", [u, sk]);
    db.run("INSERT INTO tasks (id, assigned_topic_id, status) VALUES ('card-capped', 'capped', 'review')");
  });
  chat("unanswered", () => {});
  chat("stopped", (sk) => db.run("INSERT INTO activity_log VALUES (?, 'stream', ?, ?)", [sk, cancelled.STOP_PRESSED_LOG_TITLE, iso(1000)]));
  chat("fresh", (sk) => db.run("UPDATE messages SET timestamp = ? WHERE session_key = ?", [iso(5000), sk]));
  chat("compact", (sk, u) => db.run("INSERT INTO compaction_markers VALUES (?, ?, 'manual')", [sk, u]));
  chat("notice", (sk, u) => {
    answer("notice", sk, u, [cut("server-shutdown")]);
    row(db, "notice-n", sk, "assistant", { blocks: [{ kind: "background-notice", event: "closed" }] });
  });
  chat("question", (sk, u) => answer("question", sk, u, [{ kind: "tool", toolCall: { id: "q", name: "ask_user_question", status: "waiting_for_input", args: { questions: [{ question: "?" }] } } }, cut("server-shutdown")]));
  chat("landed", (sk, u) => {
    answer("landed", sk, u, [cut("server-shutdown")]);
    db.run("INSERT INTO tasks (id, assigned_topic_id, status) VALUES ('card-landed', 'landed', 'done')");
  });
  chat("working", (sk, u) => {
    answer("working", sk, u, [cut("rate-limit", "Turno interrotto: il server si è riavviato.")]);
    db.run("INSERT INTO tasks (id, assigned_topic_id, status) VALUES ('card-working', 'working', 'in_progress')");
  });
  chat("outage", (sk, u) => answer("outage", sk, u, [cut("api-unavailable")]));
  chat("probe", (sk, u) => answer("probe", sk, u, [{ kind: "ripreso", attempt: 1 }, cut("api-unavailable")]));
  chat("indirect", (sk) => row(db, "indirect-a", sk, "assistant", { blocks: [cut("api-unavailable")] }));
  chat("busy", (sk, u) => answer("busy", sk, u, [cut("server-shutdown")]));
  chat("live", (sk, u) => answer("live", sk, u, [cut("server-shutdown")]));
  chat("paused", (sk, u) => answer("paused", sk, u, [cut("server-shutdown")]));
  chat("archived", (sk, u) => answer("archived", sk, u, [cut("server-shutdown")]));
  chat("refused", (sk, u) => answer("refused", sk, u, [cut("server-shutdown")]));
  chat("inflight", (sk, u) => answer("inflight", sk, u, [cut("server-shutdown")]));
  chat("ratelimit", (sk, u) => answer("ratelimit", sk, u, [cut("rate-limit")]));
  chat("broken", (sk, u) => db.run("INSERT INTO messages (id, session_key, role, content, blocks, timestamp, sort_order, parent_id) VALUES ('broken-a', ?, 'assistant', '', '{not json', ?, 999, ?)", [sk, iso(600_000), u]));
  return chats;
}

describe("the pass of the resume", () => {
  test("same resends, same rows, same notices", async () => {
    let chats: string[] = [];
    const { bun, rust } = twins("sweep", (db) => { chats = scenario(db); });
    const topics = Object.fromEntries(chats.map((sk) => [sk, { id: sk.slice(6), archived: sk === "topic:archived" }]));
    const routes: Record<string, { status?: number; reply?: boolean; error?: string; code?: string }> = Object.fromEntries(chats.map((sk) => [sk, {}]));
    routes["topic:resend"] = { reply: true };
    routes["topic:refused"] = { status: 400, error: "no engine", code: "no_engine" };
    routes["topic:inflight"] = { status: 409, error: "busy", code: "stream_in_flight" };
    routes["topic:orphan"] = { throw: true } as never;
    const commands = { "topic:worked": [{ description: "tests", processId: "p9" }] };
    const bootedAtMs = Date.now() - 300_000;

    const log: any[] = [];
    const ctx: ripresa.CtxRipresa = {
      db: bun,
      getTopicBySessionKey: (sk) => topics[sk],
      isStreaming: (sk) => sk === "topic:live",
      providerBusy: (sk) => sk === "topic:busy",
      lastTurnEnd: () => undefined,
      bootedAtMs,
      broadcast: (m) => log.push({ broadcast: m }),
      decided: (resuming) => log.push({ decided: resuming }),
      resendStarted: (sk) => log.push({ started: sk }),
      backgroundCommands: (sk) => commands[sk as "topic:worked"] ?? [],
      abandonCut: (sk, failure) => log.push({ abandon: sk, failure: failure ?? null }),
      rateLimitFree: async () => false,
    };
    await ripresa.riprendiTurniInterrotti(ctx, async (req) => {
      const body = await req.text();
      const sk = JSON.parse(body).sessionKey as string;
      log.push({ send: body });
      const route = routes[sk]!;
      if ((route as { throw?: boolean }).throw) throw new Error("boom");
      if (route.reply) bun.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'assistant', 'resumed', '2999-01-01T00:00:00.000Z', 999)", [`reply-${sk}`, sk]);
      return new Response(JSON.stringify({ error: route.error, code: route.code }), { status: route.status ?? 200 });
    });

    // The pause is the turn gate's: here the host says it, so Bun is told by leaving the chat out.
    const got = await call("sweep", {
      db: rust, topics, routes, commands, bootedAtMs, streaming: ["topic:live"], busy: ["topic:busy"], rateLimitFree: false,
      holdKeys: { "claude-code": "claude" }, notices: tables(), orphanTexts: Object.values(ORPHAN_ERRORS),
      notSteeredSql: NOT_STEERED_ROW, machineSql: MACHINE_ROW_SQL,
    }) as any[];

    // Resends go out together: their answers come back in any order.
    const unordered = (entries: any[]) => scrub(entries).map((e: any) => JSON.stringify(e)).sort();
    expect(unordered(got)).toEqual(unordered(log));
    expect(dumpFile(rust)).toEqual(dump(bun));
    const sent = log.filter((e) => e.send).map((e) => JSON.parse(e.send).sessionKey.slice(6)).sort();
    expect(sent).toEqual(["errorwork", "inflight", "notice", "orphan", "outage", "paused", "probe", "refused", "resend", "unanswered", "worked"]);
    bun.close();
  });

  test("a database the pass cannot read: nothing is resent, and it says it decided nothing", async () => {
    const { bun, rust } = twins("broken", (db) => db.exec("DROP TABLE messages"));
    const log: unknown[] = [];
    await ripresa.riprendiTurniInterrotti({ db: bun, getTopicBySessionKey: () => null, decided: (r) => log.push({ decided: r }) }, async () => null);
    expect(await call("sweep", { db: rust, notSteeredSql: NOT_STEERED_ROW, notices: tables() })).toEqual(log);
    expect(await call("sweep", { db: rust, refusal: "quiet", notices: tables() })).toEqual([]);
    bun.close();
  });

  test("boot partial sweep: same rows, same counts", async () => {
    for (const [name, confirmed] of [["confirmed", true], ["unconfirmed", false]] as const) {
      const { bun, rust } = twins(`partial-${name}`, (db) => {
        row(db, "p1", "topic:a", "user");
        row(db, "p2", "topic:a", "assistant", { partial: 1 });
        row(db, "p3", "topic:b", "assistant", { partial: 1 });
      });
      const result = partial.runBootPartialSweep(bun as never, { listConfirmed: confirmed, liveSessions: new Set(["topic:b"]) });
      const closed = ["topic:a", "topic:b", "topic:b"].map((sk) => partial.closeKeptPartials(bun as never, sk));
      const got = await call("partialSweep", { db: rust, confirmed, live: ["topic:b"], close: ["topic:a", "topic:b", "topic:b"] });
      expect(got).toEqual({ ...result, closed });
      expect(dumpFile(rust)).toEqual(dump(bun));
      bun.close();
    }
    for (const text of ["short", "⚠️ " + "è".repeat(200)]) {
      expect(await call("frames", { text })).toEqual([
        partial.restartNotificationFrame("t", "s", "i", text), partial.threadChangedFrame({ id: "t" }, "s"),
      ]);
    }
  });
});

describe("the sweep of silent streams", () => {
  test("three ticks: held, rescued, extended, frozen, hung, finalized, dropped", async () => {
    const start = Date.UTC(2026, 0, 1, 12);
    const timeoutMs = 180_000;
    const minutes = (n: number) => n * 60_000;
    const running = (ago: number) => [{ id: "t", status: "running", startedAt: start - minutes(ago) }];
    const cases: Record<string, { alive?: boolean; message?: any; quiet?: number; ask?: number; checks?: boolean; frozen?: number }> = {
      fine: { quiet: 1, alive: true },
      dead: { quiet: 4, alive: false, message: { partial: true, content: "" } },
      deadprose: { quiet: 4, alive: false, message: { partial: true, content: "half an answer" } },
      unknown: { quiet: 4 },
      quiet: { quiet: 4, alive: true },
      frozen: { quiet: 11, alive: true },
      working: { quiet: 11, alive: true, message: { partial: true, content: "", toolCalls: running(5) } },
      blocks: { quiet: 11, alive: true, message: { partial: true, content: "", blocks: [{ kind: "tool", toolCall: running(5)[0] }] } },
      hung: { quiet: 11, alive: true, message: { partial: true, content: "", toolCalls: running(40) } },
      thawed: { quiet: 11, alive: true, frozen: minutes(20), message: { partial: true, content: "", toolCalls: running(40) } },
      checks: { quiet: 11, alive: true, checks: true, message: { partial: true, content: "", toolCalls: running(90) } },
      asked: { quiet: 30, alive: true, ask: minutes(25) },
      askdead: { quiet: 30, alive: false, ask: minutes(25) },
      final: { quiet: 30, alive: true, message: { partial: false } },
      gone: { quiet: 30, message: null },
    };
    const order = Object.keys(cases);
    const ticks = [start, start + minutes(4), start + minutes(12)];
    const messages = Object.fromEntries(order.map((sk) => [`m-${sk}`, cases[sk]!.message === undefined ? { partial: true, content: "text" } : cases[sk]!.message]));
    const by = <T>(pick: (c: (typeof cases)[string]) => T | undefined) => Object.fromEntries(order.flatMap((sk) => {
      const v = pick(cases[sk]!);
      return v === undefined ? [] : [[sk, v]];
    }));
    const streams = Object.fromEntries(order.map((sk) => [sk, { messageId: `m-${sk}`, lastActivityMs: start - minutes(cases[sk]!.quiet ?? 0) }]));
    const topicIds = Object.fromEntries(order.filter((sk) => sk !== "unknown").map((sk) => [sk, `id-${sk}`]));
    const interrupted = { dead: [{ id: "x", error: "interrupted", endedAt: 5 }, { id: "y" }] };

    let now = start;
    let log: any[] = [];
    const activeStreams = new Map(order.map((sk) => [sk, {
      sessionKey: sk, messageId: `m-${sk}`, content: "", lastActivity: new Date(streams[sk]!.lastActivityMs).toISOString(),
      abortController: { abort: () => log.push(["abortStream", sk]) },
    }]));
    const original = activeStreams.delete.bind(activeStreams);
    let ending = false;
    activeStreams.delete = (sk: string) => { if (!ending) log.push(["drop", sk]); return original(sk); };
    const off = onTurnEnded((sk) => log.push(["turnEnded", sk]));
    const rescued = new Set<string>();
    const silence = new Map();
    const expected = ticks.map((at) => {
      now = at;
      log = [];
      const outcomes = stale.sweepStaleStreams({
        now: () => now, timeoutMs, activeStreams, rescued, silence,
        getMessageById: (id) => messages[id],
        humanHoldAgeMs: (sk) => cases[sk]!.ask ?? null,
        childAlive: (sk) => cases[sk]!.alive,
        waitingOnOurChecks: (sk) => cases[sk]!.checks === true,
        frozenMsSince: (sk) => cases[sk]!.frozen ?? 0,
        resyncStream: (sk) => log.push(["resync", sk]),
        cancelAsk: (sk, reason) => log.push(["cancelAsk", sk, reason]),
        updateStreamActivity: (sk) => { activeStreams.get(sk)!.lastActivity = new Date(now + 5).toISOString(); log.push(["activity", sk]); },
        getTopicId: (sk) => topicIds[sk],
        abortProvider: (sk) => log.push(["abortProvider", sk]),
        endStream: (sk) => { log.push(["endStream", sk]); ending = true; activeStreams.delete(sk); ending = false; return interrupted[sk as "dead"] ?? []; },
        broadcast: (m) => log.push(["broadcast", plain(m)]),
        finalizeMessage: (a) => log.push(["finalize", a.messageId, a.marker, a.interruption.text, a.interruption.cause]),
        recordTurnEnd: (sk) => log.push(["turnEnd", sk]),
        warn: (m) => log.push(["warn", m]),
        info: (m) => log.push(["info", m]),
      });
      return { outcomes: [...outcomes], log };
    });
    off();
    const got = await call("stale", {
      order, streams, messages, ticks, timeoutMs, topicIds, interrupted,
      alive: by((c) => c.alive), askAge: by((c) => c.ask), checks: by((c) => c.checks), frozen: by((c) => c.frozen),
    });
    expect(got).toEqual(plain(expected));
    const seen = new Set(expected.flatMap((t) => t.outcomes.map((o) => o[1])));
    expect(seen).toEqual(new Set(["dropped", "held", "rescued", "extended", "finalized"]));
  });

  test("foreground tool hold, unreadable shapes included", async () => {
    const now = 10_000_000;
    const cases = [
      null, {}, { toolCalls: "" }, { toolCalls: "{bad" }, { toolCalls: "{}" }, { toolCalls: [] },
      { toolCalls: [{ status: "running" }] }, { toolCalls: [{ status: "pending", startedAt: now - 1 }] },
      { toolCalls: [{ status: "running", startedAt: 0 }] }, { blocks: [{ toolCall: { status: "running", startedAt: now - 2_000_000 } }] },
      { toolCalls: '[{"status":"success"}]', blocks: "[null]" },
    ];
    expect(await call("foreground", { cases, now })).toEqual(cases.map((c) => stale.foregroundToolHold(c, now)));
  });
});

describe("permissions", () => {
  test("where the panel is painted", async () => {
    const calls = (...c: unknown[]) => JSON.stringify(c);
    const rows = [
      null, {}, { tool_calls: "{bad" }, { tool_calls: "{}" }, { tool_calls: "null" }, { blocks: "[1]" },
      { tool_calls: calls({ id: "a", name: "Bash", status: "running" }, { id: "b", name: "Bash", status: "pending" }) },
      { tool_calls: calls({ id: "tu", name: "Bash", status: "awaiting_permission", permissionRequest: { a: 1 } }) },
      { tool_calls: "[]", blocks: calls({ kind: "tool", toolCall: { id: "tu", name: "Write", status: "awaiting_permission", permissionRequest: {} } }) },
      { tool_calls: calls({ id: "tu", name: "Bash", status: "awaiting_permission", permissionRequest: 1 }), blocks: calls({ kind: "tool", toolCall: { id: "tu", name: "", status: "running" } }) },
      { tool_calls: calls({ id: "z", name: "Bash", status: "success" }) },
    ];
    for (const r of rows) {
      expect(await call("paint", { row: r, id: "tu", name: "Bash" })).toEqual(
        plain([paint.decidePermissionPaint(r as never, "tu", "Bash"), paint.toolNameOnRow(r as never, "tu")]),
      );
    }
  });

  test("the rendez-vous, errors included", async () => {
    const s = "parity-permission";
    const now = Date.now();
    const steps: any[] = [
      ["has", s, "a"], ["deliver", s, "a", "allow"], ["begin", s, "a", 1000, now, "Bash: ls"], ["begin", s, "a", 1000, now + 999], ["begin", s, "a", 1000, now + 1000],
      ["age", s, "a", now + 50], ["age", s, "zz", now], ["begin", s, "b", 1000, now + 10], ["oldest", s, now + 100],
      ["wait", s, "a", "w1"], ["wait", s, "a", "w2"], ["result", "w1"], ["deliver", s, "a", "deny"], ["result", "w2"],
      ["wait", s, "b", "w3"], ["result", "w3"], ["deliver", s, "b", "allow_always"], ["wait", s, "b", "w4"], ["result", "w4"], ["taken", s, "b"],
      ["begin", s, "c", 1000, now], ["alias", s, "c", "row-c"], ["alias", s, "c", "c"], ["resolve", s, "row-c"], ["resolve", s, "c"], ["resolve", s, "nope"],
      ["begin", s, "d", 1000, now], ["allowAll", s], ["sessionHas", s], ["taken", s, "c"], ["resolve", s, "row-c"],
      ["begin", s, "e", 1000, now], ["wait", s, "e", "w5"], ["cancel", s, "e", "expired"], ["result", "w5"],
      ["begin", s, "f", 1000, now], ["begin", s, "g", 1000, now], ["wait", s, "f", "w6"], ["cancelAll", s, "turn over"], ["result", "w6"], ["cancelAll", s, "again"],
      ["begin", s, "h", 1000, now], ["end", s, "h"], ["end", s, "h"],
    ];
    const holds: unknown[] = [];
    const off = onHumanHoldChange((c) => holds.push(plain(c)));
    const legs = new Map<string, Promise<unknown>>();
    const out: unknown[] = [];
    for (const [op, ...a] of steps as [string, ...any[]][]) {
      const run = async (): Promise<unknown> => {
        switch (op) {
          case "begin": return bridge.beginPermission(a[0], a[1], a[2], a[3], a[4] ?? null);
          case "wait": legs.set(a[2], bridge.waitForDecision(a[0], a[1], { timeoutMs: 20 }).then((ok) => ({ ok }), (e) => ({ code: e.code, message: e.message }))); return null;
          case "result": return await legs.get(a[0]);
          case "deliver": return bridge.deliverDecision(a[0], a[1], a[2]);
          case "taken": return bridge.takeBufferedDecision(a[0], a[1]) ?? null;
          case "has": return bridge.hasPendingPermission(a[0], a[1]);
          case "alias": bridge.aliasPermission(a[0], a[1], a[2]); return null;
          case "resolve": return bridge.resolvePendingPermission(a[0], a[1]);
          case "allowAll": return bridge.allowPendingPermissions(a[0]);
          case "sessionHas": return bridge.sessionHasPendingPermission(a[0]);
          case "age": return bridge.permissionAgeMs(a[0], a[1], a[2]);
          case "oldest": return bridge.pendingPermissionAgeMs(a[0], a[1]);
          case "cancel": bridge.cancelPermission(a[0], a[1], a[2]); return null;
          case "cancelAll": bridge.cancelPermissionsForSession(a[0], a[1]); return null;
          case "end": bridge.endPermission(a[0], a[1]); return null;
          default: throw new Error(op);
        }
      };
      out.push(await run());
    }
    off();
    expect(await call("permission", { steps })).toEqual({ out: plain(out), holds });
  });

  test("decisions and plan approval", async () => {
    const values = ["allow", "allow_always", "deny", "allow_free", "yes", "", 1, null];
    expect(await call("decision", { values })).toEqual(values.map((v) => [
      decision.isPermissionDecision(v), typeof v === "string" ? decision.cliDecisionFor(v as never) : "", v === "allow_free",
    ]));
    const planned = (text?: string) => ({ kind: "tool", toolCall: { id: "p", detail: { type: "plan", text } } });
    const words = [PLAN_APPROVE_LABEL, PLAN_REJECT_LABEL, PLAN_APPROVAL_QUESTION];
    for (const blocks of [[], [planned("do it")], [planned("a"), planned("  ")], [planned("a"), { kind: "text", text: "x" }], [planned(undefined)]]) {
      for (const [reason, mode, response] of [["done", "plan", { kind: "questions", answers: { [` ${PLAN_APPROVAL_QUESTION} `]: "ok" } }], ["error", "plan", { kind: "other" }], ["done", "acceptEdits", { kind: "questions" }]] as const) {
        const found = plan.findPlanAwaitingApproval(blocks as never);
        expect(await call("plan", { words, blocks, reason, mode, response })).toEqual(plain([
          plan.planApprovalSchema(), found, plan.shouldAskPlanApproval({ reason, permissionMode: mode, plan: found }), plan.isPlanApprovalAnswer(response as never),
        ]));
      }
    }
  });
});

describe("questions", () => {
  test("a question that outlives its asker", async () => {
    const ask = (id: string, status: string, extra: object = {}) => ({ id, name: "mcp__topics__ask_user_question", status, args: { questions: [{ question: " Which one? " }] }, ...extra });
    const block = (toolCall: unknown) => ({ kind: "tool", toolCall });
    const rowsets = [
      [],
      [{ id: "r1", tool_calls: "{bad", blocks: null }],
      [{ id: "r1", tool_calls: null, blocks: JSON.stringify([block(ask("q", "waiting_for_input"))]) }],
      [{ id: "r1", tool_calls: JSON.stringify([ask("q", "waiting_for_input", { askerGone: true })]), blocks: "[]" }],
      [{ id: "r2", tool_calls: "[]", blocks: JSON.stringify([block(ask("other", "waiting_for_input", { userInputSchema: { kind: "questions", questions: [{ question: "Else?" }] } }))]) },
        { id: "r1", tool_calls: null, blocks: JSON.stringify([block(ask("q", "waiting_for_input", { askerGone: true }))]) }],
      [{ id: "r1", tool_calls: null, blocks: JSON.stringify([block(ask("q", "running", { userResponse: { kind: "questions", answers: { "Which one?": "A", extra: "line\ntwo" } } }))]) }],
      [{ id: "r1", tool_calls: JSON.stringify([ask("q", "success")]), blocks: null }],
    ];
    const decode = (v: unknown) => v as string | null;
    for (const rows of rowsets) {
      for (const [open, legCallId, pending] of [[null, null, false], [{ toolCallId: "q" }, null, true], [{ questions: ["Which one?"] }, null, false], [{ questions: ["No"] }, "other", false], [{}, null, false]] as const) {
        const legRaw = [{ question: "Which one?" }];
        const legQuestions = ["Which one?"];
        const answerMap = { "Which one?": "A\nB", unasked: "kept" };
        const got = await call("question", { rows, id: "q", open, legCallId, pending, legQuestions, legRaw, answers: answerMap });
        const stored = asker.storedToolCall(rows, "q", decode);
        const src = { db: { prepare: () => ({ all: () => rows }) }, loadActiveThread: () => [...rows].reverse().map((r) => ({ id: r.id })) };
        expect(got).toEqual(plain({
          stored,
          there: asker.askerStillThere({ pendingAsk: pending, call: stored }),
          route: asker.routeAnswer({ toolCallId: "q", clicked: stored, open: (open ?? undefined) as never, legCallId }),
          live: asker.liveQuestionCallId(rows, legQuestions, decode),
          texts: asker.questionTexts(stored),
          message: asker.answerAsNextMessage(legQuestions, answerMap),
          recorded: asker.answerRecordedOnRow(rows, legRaw, decode),
          open: asker.openQuestionsOnRows(rows, decode),
          waiting: asker.toolCallWaitingOnRows(rows, "q", decode),
          has: asker.sessionHasOpenQuestion(src as never, "s", decode),
        }));
      }
    }
  });

  test("pinned questions: same answers, same rows", async () => {
    const { bun, rust } = twins("open", (db) => db.run("INSERT INTO topics (id, session_key) VALUES ('t', 'topic:t')"));
    const options = [{ label: "A" }, { label: "B", recommended: true }];
    const long = "q".repeat(599) + "😀tail";
    const run = (step: any[], ids: string[]): unknown => {
      const [op, ...a] = step;
      switch (op) {
        case "ask": return questions.askOpenQuestion(bun, { topicId: a[0], question: a[1], images: a[2], options: a[3] });
        case "list": return questions.listOpenQuestions(bun, a[0]);
        case "all": return questions.listAllOpenQuestions(bun);
        case "close": return questions.closeOpenQuestion(bun, a[0], a[1], a[2]);
        case "answered": return questions.closeQuestionsAnsweredBy(bun, a[0], a[1]);
        case "normalize": return questions.normalizeOptions(a[0]);
        default: throw new Error(op);
      }
    };
    const steps: any[][] = [
      ["ask", "t", "  Which one?  ", [], options], ["ask", "t", "Which one?", [], []], ["ask", "t", "Which one?", ["/p.png"], options],
      ["ask", "t", long, [], []], ["ask", "other", "Which one?", [], options], ["list", "t"], ["all"],
      ["normalize", "not a list"], ["normalize", ["x", " ", { label: 3, description: " d ", image: " i ", recommended: true }, { label: "y", recommended: true }, null, {}, "a", "b", "c", "d"]],
      ["close", "t", "nope", "withdrawn"], ["answered", "topic:t", "no lead here"], ["answered", "topic:none", "x"], ["list", "t"],
    ];
    const expected = steps.map((s) => plain(run(s, [])));
    const got = await call("openQuestions", { db: rust, steps }) as any[];
    expect(scrub(got)).toEqual(scrub(expected));
    // Closing by id: each side has its own ids.
    const bunFirst = questions.listOpenQuestions(bun, "t")[0]!;
    const rustFirst = (await call("openQuestions", { db: rust, steps: [["list", "t"]] }) as any[])[0][0];
    const answer = (q: { id: string; question: string }) => `${answers.openQuestionAnswerLead(q)} B`;
    expect(scrub(await call("openQuestions", { db: rust, steps: [["answered", "topic:t", answer(rustFirst)], ["list", "t"], ["close", "t", rustFirst.id, "answered"]] })))
      .toEqual(scrub([questions.closeQuestionsAnsweredBy(bun, "topic:t", answer(bunFirst)), questions.listOpenQuestions(bun, "t"), plain(questions.closeOpenQuestion(bun, "t", bunFirst.id, "answered"))]));
    bun.close();
  });

  test("answers to pinned questions, taken apart and made readable", async () => {
    const q = { id: "01234567-aaaa", question: "Which one?" };
    const lead = answers.openQuestionAnswerLead(q);
    const texts = [
      "plain", "with «quotes»", `${lead} A`, `typed first\n\n${lead} A\n\n${lead.replace("Which one?", "And «this»?")} B`,
      "Risposta alla domanda aperta 0123abcd «vecchia»: sì", "inline Answer to open question 0123abcd «x»: y", "Answer to open question 0123abcd «cut",
      "Answer to open question 0123abcd «open «quote»: y", `${lead} A\n\nAnswer to open question 89abcdef «never closed`, "  ", `\ufeff${lead}\u00a0A `,
    ];
    expect(await call("answers", { texts })).toEqual(plain(texts.map((t) => [
      answers.splitOpenQuestionAnswers(t), answers.readableAnswers(t), answers.answersOpenQuestion(t, { id: "0123456789", question: "Which one?" }),
    ])));
  });
});

test("what the boot does with the native turns in the broker", async () => {
  const sessions = [
    { id: "1", sessionKey: "a", alive: true, endOffset: 0 },
    { id: "2", sessionKey: "b", alive: false, endOffset: 5, createdAt: 100 },
    { id: "3", sessionKey: "c", alive: false, endOffset: 5, createdAt: 10 },
    { id: "4", sessionKey: "d", alive: false, endOffset: 0 },
    { id: "5", sessionKey: "e", alive: false, endOffset: 5 },
  ];
  const since: Record<string, number> = { b: 50, c: 50, d: 1, e: 1 };
  for (const detached of [true, false]) {
    for (const claims of [[], [{ name: "topics", claims: true, alive: false }, { name: "claude-code", claims: true, alive: true }], [{ name: "topics", claims: true, alive: false }], [{ name: "topics", claims: false, alive: true }]] as const) {
      expect(await call("nativeBoot", { sessions, detached, since, claims })).toEqual(plain([
        native.classifyNativeBootSessions(sessions, detached, (sk) => since[sk] ?? null), native.pickTurnOwner(claims as never),
      ]));
    }
  }
});

describe("what the other slices ask of the resume", () => {
  test("who answers, what is owed, what can still be resumed", async () => {
    let chats: string[] = [];
    const { bun, rust } = twins("queries", (db) => { chats = scenario(db); });
    const topics = Object.fromEntries(chats.map((sk) => [sk, { id: sk.slice(6), archived: sk === "topic:archived" }]));
    const now = Date.now();
    const rows = chats.map((sk) => ({ sk, row: `${sk.slice(6)}-a`, topic: sk.slice(6) }));
    const wakeBlocks = [{ kind: "ripreso", attempt: 1 }, cut("api-unavailable")];
    const wakes = ["outage", "probe", "capped", "resend"].map((n) => ({ sk: `topic:${n}`, id: `${n}-a`, wakeId: `${n}-u`, blocks: wakeBlocks, timestampMs: now - 1000 }));
    const ctx = { db: bun, getTopicBySessionKey: (sk: string) => topics[sk], isStreaming: (sk: string) => sk === "topic:live", providerBusy: (sk: string) => sk === "topic:busy", lastTurnEnd: () => undefined };
    const expected: unknown[] = [];
    for (const q of rows) {
      expected.push([
        ripresa.answersPersonsMessage(bun, q.sk, q.row), ripresa.directAnswerNow(bun, q.sk, q.row), ripresa.isChatsLastWord(bun, q.sk, q.row),
        ripresa.outageCutPickedUp(bun, q.sk, q.row, q.topic), ripresa.outageResendOwed(bun, q.sk, { id: q.topic }, now),
        await ripresa.cutTurnResumable(ctx as never, q.sk), ripresa.cardHold(bun, q.topic),
      ]);
    }
    for (const w of wakes) expected.push(ripresa.outageResendAttempt(bun, w.sk, w as never));
    const got = await call("queries", {
      db: rust, topics, rows, wakes, now, streaming: ["topic:live"], busy: ["topic:busy"], notices: tables(),
      orphanTexts: Object.values(ORPHAN_ERRORS), notSteeredSql: NOT_STEERED_ROW, machineSql: MACHINE_ROW_SQL,
    });
    expect(got).toEqual(plain(expected));
    expect(dumpFile(rust)).toEqual(dump(bun));
    bun.close();
  });

  test("a stale side question goes with every row that points at it", async () => {
    const prefix = SIDE_QUESTION_TOPIC_PREFIX;
    const now = Date.UTC(2026, 0, 1, 12);
    const at = (ago: number) => new Date(now - ago).toISOString();
    const ids = ["old", "new", "busy", "plain", "stuck"].map((n) => prefix + n);
    const { bun, rust } = twins("side", (db) => {
      db.exec("DROP TABLE topics");
      db.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, created_at TEXT, project_path TEXT); CREATE TABLE chat_forks (session_key TEXT, runtime TEXT);");
      db.exec("CREATE TABLE notification_log (target_kind TEXT, target_id TEXT, group_key TEXT); CREATE TABLE subject_attention (subject TEXT);");
      for (const id of [...ids, "keep"]) {
        const sk = `s:${id}`;
        db.run("INSERT INTO topics (id, session_key, created_at) VALUES (?, ?, ?)", [id, sk, at(id.endsWith("new") ? 1000 : 3_600_000)]);
        db.run("INSERT INTO chat_forks VALUES (?, ?)", [sk, id.endsWith("plain") ? "native" : "claude-cli"]);
        row(db, `m-${id}`, sk, "user");
        db.run("INSERT INTO notification_log VALUES ('topic', ?, ?)", [id, `topic:${id}`]);
        db.run("INSERT INTO subject_attention VALUES (?)", [`topic:${id}`]);
        db.run("INSERT INTO tasks (id, assigned_topic_id) VALUES (?, ?)", [`t-${id}`, id]);
      }
    });
    const log: unknown[] = [];
    const getTopic = (id: string) => {
      const r = bun.query("SELECT id, session_key, created_at FROM topics WHERE id = ?").get(id) as any;
      return r && { id: r.id, sessionKey: r.session_key, createdAt: r.created_at };
    };
    const busy = `s:${prefix}busy`;
    const stuck = `s:${prefix}stuck`;
    const deps = {
      db: bun, getTopic, isStreaming: (sk: string) => sk === busy, now: () => now, stopProcesses: (id: string) => log.push(["stop", id]),
      resolveProvider: () => ({ discardEphemeralSession: async (sk: string) => {
        if (sk === stuck) throw new Error("Claude provider cannot discard ephemeral sessions");
        log.push(["discard", sk]);
      } }),
    };
    const removed = await cleanupStaleSideQuestions(deps as never);
    const wanted = [`${prefix}busy`, `${prefix}plain`, "keep", `${prefix}new`];
    const errors = [];
    for (const id of wanted) errors.push(await deleteSideQuestion(deps as never, getTopic(id) as never).then(() => null, (e) => e.message));
    const got = await call("side", { db: rust, prefix, now, streaming: [busy], undiscardable: [stuck], delete: wanted });
    expect(got).toEqual({ removed, errors, log });
    const all = (db: Database) => ["topics", "chat_forks", "messages", "notification_log", "subject_attention", "tasks"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY rowid`).all());
    const other = new Database(rust);
    expect(all(other)).toEqual(all(bun));
    other.close();
    bun.close();
  });

  test("idle native checkouts: clean and pushed go, the rest stays with its reason", async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { env: gitEnv(), cwd, stdio: "pipe" });
    const build = (side: string) => {
      const base = join(root, `checkouts-${side}`);
      const origin = join(base, "origin.git");
      const repo = join(base, "repo");
      const dir = scratchDir("native-chat", base);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
      execFileSync("git", ["clone", "-q", origin, repo], { env: gitEnv(), stdio: "pipe" });
      writeFileSync(join(repo, "a"), "a");
      writeFileSync(join(repo, ".gitignore"), "node_modules\nignored\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "one");
      git(repo, "push", "-q", "origin", "HEAD:main");
      for (const name of ["clean", "dirty", "ignored", "modules", "ahead", "live", "recent"]) git(repo, "worktree", "add", "-q", "--detach", join(dir, name));
      writeFileSync(join(dir, "dirty", "new"), "x");
      writeFileSync(join(dir, "ignored", "ignored"), "x");
      mkdirSync(join(dir, "modules", "node_modules"));
      writeFileSync(join(dir, "modules", "node_modules", "x"), "x");
      writeFileSync(join(dir, "ahead", "a"), "b");
      git(join(dir, "ahead"), "commit", "-qam", "local");
      utimesSync(join(dir, "recent", "a"), new Date("2099-01-01"), new Date("2099-01-01"));
      mkdirSync(join(dir, "plain"));
      return { base, dir };
    };
    const now = Date.now() + 48 * 3_600_000;
    const bun = build("bun");
    const rust = build("rust");
    const report = await sweepNativeChatCheckouts({ root: bun.base, liveSessionKeys: () => ["key-live"], now: () => now, listOnly: () => false });
    // Bun names a checkout by the hash of its session key, the fake by the key itself.
    const expected = await sweepNativeChatCheckouts({ root: bun.base, liveSessionKeys: () => [], now: () => now, maxPerRun: 0, listOnly: () => false });
    expect(expected.removed).toEqual([]);
    const names = (paths: string[]) => paths.map((p) => basename(p)).sort();
    const got = await call("nativeSweep", { dir: rust.dir, live: ["live"], now }) as { removed: string[]; kept: [string, string][] };
    // `live` is judged by name here, so Bun removed it (its key hashes elsewhere) and Rust keeps it.
    expect([...got.removed, "live"].sort()).toEqual(names(report.removed));
    expect(got.kept.filter(([n]) => n !== "live").sort()).toEqual(report.kept.map((k) => [basename(k.path), k.reason]).sort() as never);
    expect(got.kept).toContainEqual(["live", "live"]);
  });

  test("a question fence as prose", async () => {
    const contents = [
      "no fence", "```question\nWhich?\n- A\n- B\n```", "context\n\n```question\nCost $& or $$?\n- $1\n```\nafter", "```question\nnever closed", "```question\n```",
    ];
    const cases = contents.map((content) => ({ content, parsed: plain(parseQuestionBlock(content)) }));
    expect(await call("prose", { cases })).toEqual(contents.map(questionToProse));
  });

  test("a rescue says why it could not act", async () => {
    for (const owner of [null, { name: "p" }, { resync: true }, { name: "p", resync: false }, { name: "p", resync: "boom" }]) {
      const log: string[] = [];
      const provider = owner && {
        name: owner.name,
        ...(owner.resync === undefined ? {} : { resyncStream: async () => { if (typeof owner.resync === "string") throw new Error(owner.resync); return owner.resync as boolean; } }),
      };
      const ok = await stale.rescueByOwner("s", provider, (m) => log.push(m));
      expect(await call("rescue", { owner })).toEqual([ok, log]);
    }
  });
});

test("a key approval from the phone is used once and expires", async () => {
  resetPersonKeyApprovalForTests();
  const steps: [string, string, number][] = [
    ["consume", "f", 0], ["approve", "f", 0], ["consume", "f", 600_000], ["consume", "f", 1], ["approve", "g", 0], ["consume", "g", 600_001],
    ["announce", "", 20_000], ["announce", "", 34_999], ["announce", "", 35_000],
  ];
  const expected = steps.map(([op, f, now]) =>
    op === "approve" ? (approvePersonKey(f, now), null) : op === "consume" ? consumePersonKeyApproval(f, now) : mayAnnounceEnrollRequest(now));
  expect(await call("personKey", { steps })).toEqual(expected);
});
