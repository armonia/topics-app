/**
 * The message thread in Rust (`native/server-prompt/src/thread`) held to what
 * the Bun server did: the same operations on the same rows, then the answers
 * and every row compared. What Bun did (answers, rows, ids, log, long ones as a
 * SHA-256) is in `thread.cases.json`, with the answers of the functions of other
 * areas (ports) that the driver calls back for.
 *
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   cargo build --release --manifest-path native/server-prompt/Cargo.toml
 *   bun test ./native/server-prompt/parity/thread.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { migratedDatabase } from "../../chat-schema";
import { recordedCases } from "../../recorded";
import { encodeCol } from "../../../shared/message-blob";

const BIN = join(import.meta.dir, "../target/release", process.platform === "win32" ? "thread_driver.exe" : "thread_driver");
const NOW = Date.parse("2026-10-01T10:00:00.000Z");
const TABLES = ["messages", "active_branches", "topic_pinned_messages", "mentions", "compaction_markers", "message_tool_outputs"];

const cases = recordedCases(import.meta.path);
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const root = mkdtempSync(join(tmpdir(), "thread-parity-"));
let ids = 0;

let rustDbPath = "";

const child = spawn(BIN, [], { stdio: ["pipe", "pipe", "ignore"] });
let onAnswer: ((v: any) => void) | null = null;
createInterface({ input: child.stdout! }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.call) {
    const value = cases.take(`port ${message.call} ${sha(JSON.stringify(message.args)).slice(0, 16)}`);
    child.stdin!.write(`${JSON.stringify(value)}\n`);
    return;
  }
  onAnswer?.(message);
});
const rust = (op: string, args: unknown[], startIds: number) => new Promise<{ ok?: unknown; error?: string; log: string[]; ids: number }>((done) => {
  onAnswer = done;
  child.stdin!.write(`${JSON.stringify({ db: rustDbPath, op, args, now: Date.now(), ids: startIds })}\n`);
});

const dump = (path: string) => {
  const db = new Database(path);
  try {
    return TABLES.map((t) => {
      const rows = db.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all() as Record<string, unknown>[];
      return `${t}: ${JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? { blob: Buffer.from(Bun.zstdDecompressSync(v)).toString() } : v]))))}`;
    });
  } finally {
    db.close();
  }
};

/** What is kept of an answer: its JSON text, or its hash when long. */
const kept = (text: string) => (text.length <= 300 ? text : `sha256 ${text.length} ${sha(text)}`);

/** Runs `op` on Rust and compares answer (or error message) and rows with Bun's. */
async function both(op: string, ...args: unknown[]) {
  const start = ids;
  const bunSaid = cases.take<{ failed: boolean; expected: string; log: string[]; ids: number; rows: string[] }>(`op ${op}`);
  const answer = await rust(op, args, start);
  if (bunSaid.failed) {
    expect({ op, failed: answer.error !== undefined }).toEqual({ op, failed: true });
    // A TypeError of JavaScript has its own wording; SQLite's message is the same.
    if (/constraint|SQLite/i.test(bunSaid.expected)) expect(answer.error!).toBe(bunSaid.expected);
  } else {
    expect(answer.error).toBeUndefined();
    expect(kept(JSON.stringify(answer.ok))).toBe(bunSaid.expected);
  }
  expect(answer.log.filter((l) => /^(route|awaits|answered) /.test(l))).toEqual(bunSaid.log);
  expect(answer.ids).toBe(bunSaid.ids);
  ids = bunSaid.ids;
  expect(dump(rustDbPath).map(kept)).toEqual(bunSaid.rows);
  return bunSaid.failed ? null : (answer.ok as any);
}

const SK = "topic:parity";
const long = "x".repeat(900);
const bigOutput = "line of output\n".repeat(200);

function seed(db: Database) {
  const at = "2026-09-01T00:00:00.000Z";
  db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1','P','p',?,?,?)", [SK, at, at]);
  for (const [id, sk] of [["t2", "topic:other"], ["t3", "topic:empty"], ["t4", "topic:none"]]) {
    db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?,?,?,?,?,?)", [id!, id!, id!, sk!, at, at]);
  }
  const insert = (id: string, role: string, content: string | null, order: number, parent: string | null, extra: Record<string, unknown> = {}, sk = SK) => {
    const row: Record<string, unknown> = { id, session_key: sk, role, content, timestamp: at, sort_order: order, parent_id: parent, branch_index: 0, ...extra };
    const keys = Object.keys(row);
    db.run(`INSERT INTO messages (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, keys.map((k) => row[k]) as never);
  };
  db.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('p1','One',1,1), ('p2','Two',1,1)");
  db.run("INSERT INTO devices (id, name, token_hash, created_at) VALUES ('d','d','h',1)");
  insert("u1", "user", "hello", 0, null, { author_person_id: "p1", client_message_id: "c1" });
  insert("a1", "assistant", "first answer", 1, "u1", {
    thinking: "hm", latency_ms: 12, usage_prompt_tokens: 10, cost_cents: 3, model: "m", end_reason: "done",
    media: '["a.png"]',
    tool_calls: JSON.stringify([
      { id: "t1", name: "Bash", args: {}, status: "success", detail: { type: "shell", command: "ls", output: long }, result: long },
      { id: "t2", name: "X", args: {}, status: "success", detail: { type: "brand-new-kind", payload: 1 } },
      { id: "t3", name: "Read", args: {}, status: "success", detail: { type: "shell" } },
    ]),
  });
  insert("a1b", "assistant", "second branch", 2, "u1", { branch_index: 1, blocks: encodeCol(JSON.stringify([{ kind: "text", text: long }, { kind: "tool", toolCall: { id: "b1", name: "Bash", args: {}, status: "success", detail: { type: "shell", command: "ls", output: "ok" } } }])) });
  db.run("INSERT INTO active_branches (parent_id, session_key, active_branch_index) VALUES ('u1', ?, 1)", [SK]);
  insert("u2", "user", "[Chat messages since your last reply] x", 3, "a1b");
  insert("u3", "user", "go on", 4, "u2");
  insert("a3", "assistant", "", 5, "u3", { partial: 1, tool_calls: "not json", blocks: "not json", media: "{bad" });
  db.run("INSERT INTO topic_pinned_messages (topic_id, message_id) VALUES ('t1','a3')");
  // Another session, to check that nothing reaches it.
  insert("o1", "user", "other", 0, null, {}, "topic:other");
}

beforeAll(() => {
  setSystemTime(new Date(NOW));
  rustDbPath = join(root, "rust.db");
  const db = migratedDatabase(rustDbPath);
  db.run("PRAGMA journal_mode = WAL");
  seed(db);
  db.close();
});

afterAll(() => {
  child.kill();
  setSystemTime();
  rmSync(root, { recursive: true, force: true });
});

describe("thread, Rust against Bun on the same rows", () => {
  test("statements are the same SQL", async () => {
    const answer = (await rust("statements", [], 0)).ok as { all: [string, string][]; scan: string; list: string };
    const norm = (s: string) => s.replace(/\?\d*|\$\w+/g, "NULL").replace(/\s+/g, " ").trim();
    const stmts = cases.take<Record<string, string>>("statements");
    expect(answer.all.map(([n]) => n).sort()).toEqual(Object.keys(stmts).sort());
    for (const [name, sql] of answer.all) {
      const columns = /List/.test(name) ? answer.list : answer.scan;
      expect(`${name}: ${norm(sql.replace("{columns}", columns))}`).toBe(`${name}: ${stmts[name]}`);
    }
    expect(answer.scan).toBe(cases.take("scan columns"));
    expect(answer.list).toBe(cases.take("list columns"));
  });

  test("reads", async () => {
    for (const sk of [SK, "topic:none", "topic:other"]) {
      await both("loadActiveThread", sk, null);
      await both("loadActiveThread", sk, { withBlocks: false });
      await both("loadActiveThread", sk, { withBlocks: false, withToolCalls: false });
      await both("loadActiveThread", sk, { withToolOutputs: false });
      await both("loadHistory", sk);
      await both("loadThreadSkeleton", sk, false);
      await both("loadThreadSkeleton", sk, true);
      await both("count", sk);
    }
    for (const [limit, offset] of [[2, 0], [0, 0], [null, 0], [2, 1], [-2, 0], [1.5, 0], [100, 100], [3, 1.5]]) {
      await both("loadThreadWindow", SK, limit, offset);
    }
    const lean = await both("loadActiveThread", SK, { withBlocks: false, withToolCalls: false });
    await both("hydrate", lean, true);
    await both("hydrate", lean, false);
    for (const id of ["a1", "a1b", "a3", "nope"]) {
      await both("getById", id);
      await both("sessionKeyOf", id);
    }
    await both("siblings", "u1");
    await both("messagesPath", "/m", "topic:a/b é 😀.x");
  });

  test("appends, partials and body updates", async () => {
    await both("append", SK, "user", "a question", { authorPersonId: "p2" }, null, "key-1");
    await both("append", SK, "user", "a question again", null, null, "key-1"); // duplicate send key
    await both("append", SK, "assistant", "a notice", null, [{ kind: "text", text: long }], null);
    await both("append", SK, "system", "bad role", null, null, null);
    await both("createPartial", SK, "assistant");
    await both("updateLast", SK, { content: "streamed", thinking: "" });
    await both("updateLast", SK, { partial: false, latencyMs: 40, usagePromptTokens: 0, model: "mm", endReason: "done" });
    await both("updateLast", SK, { toolCalls: [{ id: "k", name: "Bash", args: {}, status: "success", result: "r" }] });
    await both("updateLast", SK, { blocks: [{ kind: "tool", toolCall: { id: "big", name: "Bash", args: {}, status: "success", detail: { type: "shell", command: "ls", output: bigOutput }, result: bigOutput } }], partial: false });
    await both("loadActiveThread", SK, null);
    await both("loadActiveThread", SK, { withToolOutputs: false });
    await both("updateLast", "topic:none", { content: "x" });
    await both("updateLast", SK, { content: "by id" }, { rowId: "a1" });
    await both("updateLast", "topic:other", { content: "x" }, { rowId: "a1" });
    await both("appendToLast", SK, "-more", "think");
    await both("appendToLast", "topic:none", "x", null);
    await both("finalizeLast", SK);
    await both("finalizeLast", "topic:none");
    await both("appendImported", SK, [
      { id: "imp1", role: "user", content: "imported", timestamp: "2026-09-02T00:00:00.000Z", parentId: null },
      { id: "imp2", role: "assistant", content: "", timestamp: "2026-09-02T00:00:01.000Z", parentId: "imp1", partial: true, toolCalls: [{ id: "q", name: "B", args: {}, status: "success" }] },
    ]);
    await both("appendImported", SK, [{ id: "imp3", role: "user", content: "ok", timestamp: "t" }, { id: "imp1", role: "user", content: "dup", timestamp: "t" }]);
    await both("appendImported", SK, []);
  });

  test("reattach and headstone", async () => {
    await both("reattach", SK);
    await both("reattach", SK);
    await both("updateLast", SK, { partial: false, endReason: "closed-outside" });
    await both("reattach", SK);
    await both("updateLast", SK, { partial: false, latencyMs: 1, endReason: "done" });
    await both("reattach", SK);
    await both("reattach", "topic:empty");
    await both("headstone", SK);
    await both("headstone", "topic:other");
  });

  test("tool calls", async () => {
    await both("append", SK, "user", "run it", null, null, null);
    await both("createPartial", SK, "assistant");
    const call = { id: "c1", name: "Bash", args: { command: "ls" }, status: "running", startedAt: 5 };
    await both("addToolCall", SK, call, null);
    await both("addToolCall", SK, { ...call, startedAt: 9, args: { command: "ls -l" } }, null);
    await both("addToolCall", SK, { id: "c2", name: "Ask", args: {}, status: "waiting_for_input" }, null);
    await both("toolResult", SK, "c1", "done", null, { endedAt: 7 }, null);
    await both("toolResult", SK, "c1", "boom", "failed", null, null);
    await both("toolResult", SK, "nope", "x", null, null, null);
    await both("updateLast", SK, { blocks: [{ kind: "tool", toolCall: call }] });
    await both("addToolCall", SK, { id: "c3", name: "Bash", args: {}, status: "running" }, { mirroredInBlocks: true });
    await both("toolResult", SK, "c1", "again", null, null, { mirroredInBlocks: true });
    await both("toolFields", SK, "c1", { status: "awaiting_permission", userInputSchema: { type: "x" } }, null);
    await both("toolFields", SK, "nope", { status: "x" }, null);
    await both("toolFields", "topic:none", "c1", {}, null);
    await both("addToolCall", "topic:none", call, null);
  });

  test("streams", async () => {
    const toolCalls = [
      { id: "r", name: "Bash", args: {}, status: "running" },
      { id: "p", name: "Bash", args: {}, status: "awaiting_permission" },
      { id: "q", name: "Ask", args: {}, status: "waiting_for_input" },
      { id: "plan", name: "Plan", args: {}, status: "waiting_for_input" },
      { id: "google", name: "mcp__topics__google_call", args: {}, status: "waiting_for_input" },
      { id: "ok", name: "Bash", args: {}, status: "success" },
    ];
    const blocks = [...toolCalls.map((toolCall) => ({ kind: "tool", toolCall })), { kind: "tool", toolCall: { id: "only-block", name: "B", args: {}, status: "pending" } }, { kind: "text", text: long }];
    for (const opts of [null, { keepAwaiting: ["plan"] }, { cancelQuestions: true, closedBecause: "stopped" }]) {
      const row = await both("createPartial", SK, "assistant");
      await both("updateLast", SK, { toolCalls, blocks, partial: true });
      await both("startStream", SK, row.id);
      await both("streamContent", SK, "c", "t");
      await both("endStream", SK, { rowId: "someone-else" });
      await both("isStreaming", SK);
      await both("endStream", SK, opts);
      await both("isStreaming", SK);
    }
    await both("startStream", SK, "a3"); // corrupt columns
    await both("startStream", SK, "missing"); // shadows the first
    await both("endStream", SK, { rowId: "a3" });
    await both("endStream", SK, null);
    await both("endStream", SK, null);
  });

  test("branches, deletes and empty turns", async () => {
    const mine = await both("branch", SK, "u1", "assistant", "a third version", { authorDeviceId: "d" });
    await both("branchPartial", SK, mine.id);
    await both("switchBranch", SK, "u1", 0);
    await both("loadActiveThread", SK, null);
    await both("switchBranch", SK, "u1", 9);
    await both("loadActiveThread", SK, null);
    const empty = await both("createPartial", SK, "assistant");
    await both("discardEmpty", SK, empty);
    await both("discardEmpty", SK, { id: "a1", role: "assistant", content: "" });
    await both("discardEmpty", SK, { id: "u1", role: "user", content: "" });
    await both("discardEmpty", SK, null);
    await both("deleteSubtree", SK, "a1b");
    await both("deleteSubtree", SK, "a1");
    await both("deleteSubtree", "topic:other", mine.id); // foreign session: true, nothing deleted
    await both("deleteSubtree", SK, "nope");
    await both("deleteSubtree", SK, "u1");
  });

  test("save replaces the session, or nothing", async () => {
    const thread = await both("loadActiveThread", "topic:other", null);
    await both("save", SK, [...thread.map((m: object) => ({ ...m, id: "s1" })), { id: "s2", role: "assistant", content: "c", timestamp: "t", parentId: "s1", blocks: [{ kind: "text", text: long }] }]);
    await both("save", SK, [{ id: "s3", role: "user", content: "x", timestamp: "t" }, { id: "s3", role: "user", content: "y", timestamp: "t" }]);
    await both("save", SK, []);
  });
});
