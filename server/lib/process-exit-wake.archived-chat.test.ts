/**
 * An archived chat that is still alive (a channel chat) owes the person's cut
 * message its resend like an open one: the command's wake waits behind it.
 * The wake and the sweep run here on one database.
 *
 * @covers CMDRUN-04, RESUME-01
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { RESEND_COUNTS_DDL } from "../db/test-schema";
import { deliverProcessExit, type ProcessExitWakeDeps } from "./process-exit-wake";
import { riprendiTurniInterrotti } from "./ripresa-boot";
import { chatTakesTurns } from "./wake-adoption";

const SK = "topic:t-1";

/** A chat a person archived, then wrote in; the turn that launched a command was cut by an outage. */
function channelChat(archivedMs: number): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT,
    partial INTEGER, timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER)`);
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT)");
  db.run("CREATE TABLE compaction_markers (id TEXT PRIMARY KEY, session_key TEXT, after_message_id TEXT, trigger TEXT)");
  db.run("CREATE TABLE retirements (kind TEXT, ref_id TEXT, retired_at TEXT, reason TEXT, PRIMARY KEY (kind, ref_id))");
  db.run(RESEND_COUNTS_DDL);
  db.run("INSERT INTO retirements VALUES ('topic', 't-1', ?, 'archive')", [new Date(archivedMs).toISOString()]);
  insert(db, "u-1", "user", "build it", null, Date.now() - 60_000);
  insert(db, "a-1", "assistant", "", [{ kind: "error", text: "⚠️ Turno interrotto", cause: "broker-died" }], Date.now() - 50_000, "u-1");
  return db;
}

let order = 0;
function insert(db: Database, id: string, role: string, content: string, blocks: object[] | null, atMs: number, parentId: string | null = null): void {
  db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0)",
    [id, SK, role, content, blocks ? JSON.stringify(blocks) : null, new Date(atMs).toISOString(), ++order, parentId]);
}

/** The wake of a command of that chat, with a chat route that records what reaches it. */
function wake(db: Database, sent: string[]): ProcessExitWakeDeps {
  return {
    db,
    getTopicById: () => ({ sessionKey: SK, archived: true }),
    ownedByRunningTask: () => false,
    isBusy: () => false,
    pollMs: 5,
    route: async () => {
      sent.push("command outcome");
      insert(db, "w-1", "user", "exit 0", [{ kind: "process-exit", processId: "p-1", exitCode: 0, label: "x" }], Date.now());
      return new Response("data: [DONE]\n\n", { status: 200 });
    },
  };
}

async function sweep(db: Database, sent: string[]): Promise<void> {
  const route = async () => {
    sent.push("resume");
    insert(db, "u-2", "user", "build it", null, Date.now());
    insert(db, "a-2", "assistant", "", [{ kind: "text", text: "Built." }], Date.now(), "u-2");
    return new Response("data: [DONE]\n\n", { status: 200 });
  };
  const log = console.log;
  console.log = () => {};
  try {
    await riprendiTurniInterrotti({
      db, bootedAtMs: Date.now(), defaultProvider: () => "claude-code",
      getTopicBySessionKey: () => ({ id: "t-1", archived: true, provider: null }),
    }, route as never, { responseMs: 500, streamMs: 500 });
  } finally {
    console.log = log;
  }
}

const FACTS = {
  processId: "p-1", topicId: "t-1", label: "make", exitCode: 0, durationMs: 1000, lines: ["ok"],
  startedAt: new Date(Date.now() - 55_000).toISOString(),
};

describe("a command's wake in an archived chat, after an outage cut the person's turn", () => {
  test("alive (written in after the archive): the resume goes before the command's outcome", async () => {
    const db = channelChat(Date.now() - 120_000);
    const sent: string[] = [];
    const outcome = deliverProcessExit(wake(db, sent), FACTS);
    await Bun.sleep(40);
    await sweep(db, sent);
    expect(await outcome).toBe("sent");
    expect(sent).toEqual(["resume", "command outcome"]);
  });

  // The chat launched the command after the archive, so the wake is its own,
  // but the person's message predates the archive: the sweep will not resend
  // it, and a wake waiting for that resend would wait for good.
  test("closed (archived with the turn in flight): no resume is owed, the outcome does not wait", async () => {
    const db = channelChat(Date.now() - 58_000);
    const sent: string[] = [];
    expect(chatTakesTurns(db, { id: "t-1", archived: true }, SK)).toBe(false);
    const outcome = await Promise.race([deliverProcessExit(wake(db, sent), FACTS), Bun.sleep(1000).then(() => "waiting")]);
    await sweep(db, sent);
    expect(outcome).toBe("sent");
    expect(sent).toEqual(["command outcome"]);
  });
});
