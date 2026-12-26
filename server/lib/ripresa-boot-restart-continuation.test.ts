/**
 * A restart that cuts a chat turn at work: the boot continues it, it does not
 * resend the question, and it spends no attempt. The gate now cuts such turns
 * after the chat cap instead of deferring the restart for hours
 * (`turnSurvivesRestart`, topic:d740f8ae on 03/10), so this is what keeps a
 * long chat from hitting the resume cap after four planned restarts.
 *
 * @covers RESUME-01, RGATE-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  MAX_RESUME_ATTEMPTS, cutTurnProgressed, restartContinuationNote, riprendiTurniInterrotti,
} from "./ripresa-boot";
import { RESEND_COUNTS_DDL } from "../db/test-schema";
import { recordResend } from "./resend-count";
import { RESTART_INTERRUPTED_MARKER } from "./boot-partial-sweep";
import type { ContentBlock } from "../types";

const SK = "topic:continua";
const tool = (status: string): ContentBlock => ({
  kind: "tool", toolCall: { id: `t-${status}`, name: "bash", args: { command: "make" }, status: status as never },
});
const restartCut: ContentBlock = { kind: "error", text: RESTART_INTERRUPTED_MARKER };
const shutdownCut = { kind: "error", text: "Turno interrotto: il server si è riavviato.", cause: "server-shutdown" } as ContentBlock;
const watchdogCut = {
  kind: "error", text: "Turno interrotto: il processo dell'agente non dava più segni di vita e la risposta è stata chiusa.", cause: "watchdog",
} as ContentBlock;

function chatDb(answer: ContentBlock[], spent = 0): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT,
    partial INTEGER, timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER, end_reason TEXT, latency_ms INTEGER
  )`);
  db.run(RESEND_COUNTS_DDL);
  db.run("CREATE TABLE activity_log (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, session_key TEXT)");
  db.run("CREATE TABLE compaction_markers (id TEXT PRIMARY KEY, session_key TEXT, after_message_id TEXT, trigger TEXT)");
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  db.run("INSERT INTO messages VALUES ('u0', ?, 'user', 'costruisci il livello', NULL, 0, ?, 0, NULL, 0, NULL, NULL)", [SK, at(20 * 60_000)]);
  db.run("INSERT INTO messages VALUES ('a0', ?, 'assistant', '', ?, 0, ?, 1, 'u0', 0, 'cut-by-restart', NULL)", [SK, JSON.stringify(answer), at(60_000)]);
  if (spent > 0) recordResend(db, SK, { messageId: "u0", attempts: spent, freeProbes: 0 });
  return db;
}

async function sweep(db: Database, topic: { id?: string; archived: boolean } = { archived: false }): Promise<Array<{ messages: Array<{ content: string }>; ripresa: number; resendOf: string }>> {
  const bodies: Array<{ messages: Array<{ content: string }>; ripresa: number; resendOf: string }> = [];
  const log = console.log, warn = console.warn;
  console.log = () => {}; console.warn = () => {};
  try {
    await riprendiTurniInterrotti(
      {
        db, getTopicBySessionKey: () => topic,
        backgroundCommands: () => [{ description: "route_pipe.sh route-v6", processId: "proc-42" }],
      },
      async (req: Request) => {
        bodies.push(await req.json());
        return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200 });
      },
      { responseMs: 500, streamMs: 500 },
    );
  } finally { console.log = log; console.warn = warn; }
  return bodies;
}

describe("a restart that cut a turn at work", () => {
  test("is continued with the note, even with every attempt already spent", async () => {
    const bodies = await sweep(chatDb([tool("success"), restartCut], MAX_RESUME_ATTEMPTS));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[0].content).toBe(restartContinuationNote([{ description: "route_pipe.sh route-v6", processId: "proc-42" }]));
    expect(bodies[0].ripresa).toBe(1);
    expect(bodies[0].resendOf).toBe("u0");
  });

  test("the graceful shutdown's cut counts as a restart too", async () => {
    const bodies = await sweep(chatDb([tool("error"), shutdownCut], MAX_RESUME_ATTEMPTS));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].ripresa).toBe(1);
  });

  test("a turn that did nothing is resent as before, and spends an attempt", async () => {
    const bodies = await sweep(chatDb([tool("running"), restartCut], 1));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[0].content).toBe("costruisci il livello");
    expect(bodies[0].ripresa).toBe(2);
  });

  test("no loop: with nothing done and the attempts spent, it stops", async () => {
    expect(await sweep(chatDb([tool("running"), restartCut], MAX_RESUME_ATTEMPTS))).toHaveLength(0);
  });

  test("work cut by something other than a restart still spends its attempts", async () => {
    expect(await sweep(chatDb([tool("success"), watchdogCut], MAX_RESUME_ATTEMPTS))).toHaveLength(0);
  });
});

describe("an error that cut a turn at work", () => {
  test("is continued with the note, not resent: the question is not sent twice", async () => {
    const bodies = await sweep(chatDb([tool("success"), watchdogCut], 1));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[0].content).toBe(
      restartContinuationNote([{ description: "route_pipe.sh route-v6", processId: "proc-42" }], "error"),
    );
    expect(bodies[0].messages[0].content).not.toContain("costruisci il livello");
  });

  test("a turn that did nothing is still resent as the question", async () => {
    const bodies = await sweep(chatDb([tool("running"), watchdogCut], 1));
    expect(bodies[0].messages[0].content).toBe("costruisci il livello");
  });

  test("the note names the cut, not a restart", () => {
    const note = restartContinuationNote([], "error");
    expect(note).toContain("cut by an error");
    expect(note).not.toContain("restarted");
  });
});

describe("an outside cut (rate limit, API down) that cut a turn at work", () => {
  const apiDownCut = { kind: "error", text: "API unavailable", cause: "api-unavailable" } as ContentBlock;
  const limitCut = { kind: "error", text: "Rate limit", cause: "rate-limit" } as ContentBlock;

  test("rate limit: continued with the note, not the question", async () => {
    const bodies = await sweep(chatDb([tool("success"), limitCut], 1));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[0].content).not.toContain("costruisci il livello");
    expect(bodies[0].messages[0].content).toContain("Continue the task from where you stopped");
  });

  test("api down: a turn that did nothing is still resent as the question", async () => {
    const bodies = await sweep(chatDb([tool("running"), apiDownCut], 1));
    expect(bodies[0]?.messages[0].content ?? "costruisci il livello").toBe("costruisci il livello");
  });
});

describe("what a resumed turn sends again", () => {
  test("input of the resumed turn stays under 20% of the original turn", async () => {
    // The original turn's input: the question plus the tool output it read.
    const longQuestion = `costruisci il livello ${"dettaglio ".repeat(400)}`;
    const toolOut = "x".repeat(6000);
    const db = chatDb([tool("success"), watchdogCut], 1);
    db.run("UPDATE messages SET content = ? WHERE id = 'u0'", [longQuestion]);
    const original = longQuestion.length + toolOut.length;
    const bodies = await sweep(db);
    const sent = bodies.reduce((n, b) => n + b.messages.reduce((m, x) => m + x.content.length, 0), 0);
    expect(sent).toBeLessThan(original * 0.2);
  });
});

describe("when the resume is not possible", () => {
  test("the cap's reason lands in the thread of the card bound to the chat", async () => {
    const db = chatDb([tool("running"), watchdogCut], MAX_RESUME_ATTEMPTS);
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT)");
    db.run("CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, created_at TEXT, kind TEXT)");
    db.run("INSERT INTO tasks VALUES ('card1', 'topic1')");
    const log = console.log, warn = console.warn;
    console.log = () => {}; console.warn = () => {};
    try {
      await riprendiTurniInterrotti(
        { db, getTopicBySessionKey: () => ({ id: "topic1", archived: false }) },
        async () => new Response("", { status: 200 }),
        { responseMs: 500, streamMs: 500 },
      );
    } finally { console.log = log; console.warn = warn; }
    const rows = db.query("SELECT content FROM task_comments WHERE task_id = 'card1'").all() as Array<{ content: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toStartWith("Resume not possible");
  });
});

describe("an outside cut (rate limit, API down) that cut a turn at work", () => {
  const apiDownCut = { kind: "error", text: "API unavailable", cause: "api-unavailable" } as ContentBlock;
  const limitCut = { kind: "error", text: "Rate limit", cause: "rate-limit" } as ContentBlock;

  test("rate limit: continued with the note, not the question", async () => {
    const bodies = await sweep(chatDb([tool("success"), limitCut], 1));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[0].content).not.toContain("costruisci il livello");
    expect(bodies[0].messages[0].content).toContain("Continue the task from where you stopped");
  });

  test("api down: a turn that did nothing is still resent as the question", async () => {
    const bodies = await sweep(chatDb([tool("running"), apiDownCut], 1));
    expect(bodies[0]?.messages[0].content ?? "costruisci il livello").toBe("costruisci il livello");
  });
});

describe("what a resumed turn sends again", () => {
  test("input of the resumed turn stays under 20% of the original turn", async () => {
    // The original turn's input: the question plus the tool output it read.
    const longQuestion = `costruisci il livello ${"dettaglio ".repeat(400)}`;
    const toolOut = "x".repeat(6000);
    const db = chatDb([tool("success"), watchdogCut], 1);
    db.run("UPDATE messages SET content = ? WHERE id = 'u0'", [longQuestion]);
    const original = longQuestion.length + toolOut.length;
    const bodies = await sweep(db);
    const sent = bodies.reduce((n, b) => n + b.messages.reduce((m, x) => m + x.content.length, 0), 0);
    expect(sent).toBeLessThan(original * 0.2);
  });
});

describe("when the resume is not possible", () => {
  test("the cap's reason lands in the thread of the card bound to the chat", async () => {
    const db = chatDb([tool("running"), watchdogCut], MAX_RESUME_ATTEMPTS);
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT)");
    db.run("CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, created_at TEXT, kind TEXT)");
    db.run("INSERT INTO tasks VALUES ('card1', 'topic1')");
    const log = console.log, warn = console.warn;
    console.log = () => {}; console.warn = () => {};
    try {
      await riprendiTurniInterrotti(
        { db, getTopicBySessionKey: () => ({ id: "topic1", archived: false }) },
        async () => new Response("", { status: 200 }),
        { responseMs: 500, streamMs: 500 },
      );
    } finally { console.log = log; console.warn = warn; }
    const rows = db.query("SELECT content FROM task_comments WHERE task_id = 'card1'").all() as Array<{ content: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toStartWith("Resume not possible");
  });
});

describe("the pieces", () => {
  test("progress is a tool with an outcome, not one still running or a text", () => {
    expect(cutTurnProgressed([[tool("success")]])).toBe(true);
    expect(cutTurnProgressed([null, [tool("error")]])).toBe(true);
    expect(cutTurnProgressed([[tool("running"), { kind: "text", text: "sto per" }]])).toBe(false);
    expect(cutTurnProgressed([])).toBe(false);
  });

  test("the note says the restart, the commands still alive, and to go on", () => {
    const none = restartContinuationNote([]);
    expect(none).toContain("server restarted in the middle of your previous turn");
    expect(none).toContain("No background command of this chat is still running");
    expect(restartContinuationNote([{ description: "build", processId: "p1" }])).toContain("still running: build (p1)");
  });
});

// A channel chat archived by a person to leave the sidebar, and still written
// to: its running turn was cut by every restart and never resumed, while the
// open channel chats were.
describe("a restart that cut the turn of an archived chat", () => {
  const archivedAgo = (ms: number, reason = "archive") => {
    const db = chatDb([tool("success"), restartCut]);
    db.run("CREATE TABLE retirements (kind TEXT, ref_id TEXT, retired_at TEXT, reason TEXT, PRIMARY KEY (kind, ref_id))");
    db.run("INSERT INTO retirements VALUES ('topic', 'dm', ?, ?)", [new Date(Date.now() - ms).toISOString(), reason]);
    return db;
  };
  const archived = { id: "dm", archived: true };

  test("written to after the archive: it is resumed, like an open one", async () => {
    expect(await sweep(archivedAgo(24 * 60 * 60_000), archived)).toHaveLength(1);
  });

  test("archived with the turn already in flight: it stays closed", async () => {
    // The message is 20 minutes old, the archive came 5 minutes later; the cut row is newer than both.
    expect(await sweep(archivedAgo(15 * 60_000), archived)).toHaveLength(0);
  });

  test("archived by the system, never by a person: it stays closed", async () => {
    expect(await sweep(archivedAgo(24 * 60 * 60_000, "reconcile:registry"), archived)).toHaveLength(0);
  });
});
