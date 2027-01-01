/**
 * The `turn` modules of `native/server-chat` held to what the Bun code answered
 * on the same inputs (`turn.cases.json`), errors included. The inputs are those
 * of the Bun tests of these files.
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 *   bun test ./native/server-chat/parity/turn.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as paging from "../../../shared/history-paging";
import { decodeCol, encodeCol } from "../../../shared/message-blob";
import { startDriver } from "./driver";
import { recordedCases } from "../../recorded";
import { migratedDatabase } from "../../chat-schema";

const root = mkdtempSync(join(tmpdir(), "chat-turn-"));
let driver: ReturnType<typeof startDriver>;
const quiet = { log: console.log, warn: console.warn };

beforeAll(() => {
  driver = startDriver({ PATH: process.env.PATH, HOME: root, TZ: "UTC" });
  console.log = () => {};
  console.warn = () => {};
});

afterAll(() => {
  Object.assign(console, quiet);
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** As it would leave on the wire. */
const wire = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));
const same = (rust: unknown, bun: unknown) => expect(rust).toEqual(wire(bun));
const recorded = recordedCases(import.meta.path, { root });

/** A small deterministic generator, so a failing run can be replayed. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 16) % n;
  };
}

describe("the ledger of open turns", () => {
  test("random runs of every source, end and query", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed);
      const ops = Array.from({ length: 80 }, () => {
        const key = ["a", "b", "c"][r(3)]!;
        const source = ["route", "cli", "boot"][r(3)]!;
        const kind = ["set", "set", "set", "end", "open", "state", "snapshot"][r(7)]!;
        return { do: kind, key, source, on: r(2) === 0, stopped: r(4) === 0, awaitsHuman: r(4) === 0, ignore: r(2) ? [source] : [] };
      });
      same(await driver.call("turn.ledger", { boot: "b1", ops }), recorded.take("ledger"));
    }
  });
});

describe("a message queued into a running turn", () => {
  test("random runs: offered, forwarded, taken, returned, held, unknown", async () => {
    for (let seed = 1; seed <= 80; seed++) {
      const r = random(seed);
      const ops = Array.from({ length: 60 }, (_, n) => {
        const key = ["a", "b"][r(2)]!;
        const kind = ["open", "offer", "offer", "offer", "forward", "take", "close", "taken", "left", "message", "failed", "state", "state"][r(13)]!;
        const id = `steer-${1 + r(6)}`;
        const items = [{ id: r(5) === 0 ? `steer-before-restart-${n}` : id, text: `t${r(9)}` }];
        return { do: kind, key, target: r(4), text: `m${n}`, id, items, messageId: `row${n}`, stoppedByPerson: r(3) === 0, journalLost: r(3) === 0 };
      });
      same(await driver.call("turn.steer", { ops }), recorded.take("steer"));
    }
  });
});

describe("the body of a live turn reaches its row", () => {
  function script(seed: number) {
    const r = random(seed);
    let size = 0;
    return Array.from({ length: 50 }, (_, n) => {
      const text = r(3) ? ["ciao ", "é", "🙂", ""][r(4)]! + n : "";
      size += text.length + r(40);
      const block = r(5) === 0 ? [{ kind: "text", text }, { kind: "tool", toolCall: { id: `t${n}` } }, { kind: "woken" }, { kind: "ripreso" }][r(4)] : undefined;
      return {
        do: ["request", "request", "request", "push", "flush", "stop", "dispose"][r(7)]!,
        text, thinking: r(6) === 0 ? "th" : "", ...(block ? { block } : {}),
        withText: r(2) === 0, size, force: r(6) === 0, fail: r(7) === 0,
      };
    });
  }
  test("random runs write the same rows in the same order, failures included", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const ops = script(seed);
      same(await driver.call("turn.persist", { ops }), recorded.take("persist"));
    }
  });
  test("no piece of an answer is lost: after a final flush the row holds all of it", async () => {
    for (let seed = 200; seed <= 260; seed++) {
      const ops = [...script(seed).map((o) => ({ ...o, do: o.do === "dispose" ? "push" : o.do })), { do: "flush" }];
      const log = await driver.call<any[]>("turn.persist", { ops });
      const row: any = {};
      for (const entry of log) if (entry[0] === "s") Object.assign(row, entry[1]);
      expect(row.content ?? "").toBe(ops.map((o: any) => o.text ?? "").join(""));
      expect((row.blocks ?? []).length).toBe(ops.filter((o: any) => o.block).length);
    }
  });
});

describe("the registry of the writers of live turns", () => {
  test("two writers of a session, a failing one, a turn without its row yet", async () => {
    // One session per row: the order across sessions is that of a map.
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed);
      const ops = Array.from({ length: 40 }, (_, n) => {
        const k = r(3);
        return { do: ["register", "unregister", "flush", "stopRow", "patch"][r(5)]!, key: `s${k}`, name: `w${n}`, row: r(5) === 0 ? null : `row${k}-${r(2)}`, fail: r(5) === 0, handle: r(8), tool: "t1" };
      });
      same(await driver.call("turn.flushers", { ops }), recorded.take("flushers"));
    }
  });
  test("a patch reaches only a tool that has not returned", async () => {
    const patches = ["running", "waiting_for_input", "success", "error", undefined].map((status) => ({
      blocks: [{ kind: "text", text: "a" }, { kind: "tool", toolCall: { id: "t1", status } }], id: "t1",
    }));
    patches.push({ blocks: [], id: "t1" });
    const bun = recorded.take("open tool patches");
    same((await driver.call<any>("turn.pure", { patches })).open, bun);
  });
});

describe("the inactivity cap", () => {
  test("silence, activity and a person being waited for", async () => {
    for (let seed = 1; seed <= 80; seed++) {
      const r = random(seed);
      const args = {
        provider: seed % 2 === 0, ms: 1000, rearmMs: r(2) ? 300 : undefined,
        ops: Array.from({ length: 12 }, () => ({ waiting: r(3) === 0, ...(r(2) ? { activityAt: r(1000) } : {}) })),
      };
      same(await driver.call("turn.deadline", args), recorded.take("deadline"));
    }
  });
});

describe("the action feed", () => {
  test("says only changes, follows a granted permission, closes by session", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed);
      const frames = Array.from({ length: 50 }, () => {
        const topic = r(3);
        const type = ["stream:content_chunk", "stream:thinking_chunk", "stream:tool_call", "stream:tool_result", "stream:tool_permission_required", "stream:tool_permission_resolved", "stream:error", "stream:end", "stream:start", "topic:updated"][r(10)]!;
        return {
          type, sessionKey: r(8) === 0 ? undefined : `s${topic}`, topicId: r(6) === 0 ? undefined : `t${topic}`,
          ...(type === "stream:tool_call" ? { toolCall: { name: ["Bash", "Read", "wait_for_agent"][r(3)] } } : {}),
          ...(r(15) === 0 ? { late: true } : {}),
        };
      });
      const bun = recorded.take("feed");
      same(await driver.call("turn.feed", { frames }), bun);
    }
  });
});

describe("the catch-up of a turn in flight", () => {
  test("the frame, the replayed view and the live tails", async () => {
    const running = { id: "a", name: "Bash", args: {}, status: "running" };
    const done = { id: "b", name: "Read", args: {}, status: "success", result: "r" };
    const partials = [
      {},
      { content: "c", thinking: "t", toolCalls: [running, done], blocks: [] },
      { content: "c", toolCalls: [running], blocks: [{ kind: "text", text: "x" }, { kind: "tool", toolCall: running }, { kind: "tool", toolCall: done }] },
    ];
    const streams = [
      { content: "abc", thinking: "", isThinking: false, messageId: "m" },
      { content: "abc", thinking: "why", isThinking: true, messageId: "m", retry: { attempt: 1 }, slow: true, tails: { a: "live", b: "ignored" } },
      { content: "", thinking: "", isThinking: false, messageId: "m", replayed: [{ kind: "tool", toolCall: running }], tails: { a: "live" } },
      { content: "z", thinking: "q", isThinking: false, messageId: "m", replayed: [] },
    ];
    for (const partial of partials) for (const stream of streams) for (const topicId of ["t", undefined]) {
      const bun = recorded.take("catchup");
      const rust = await driver.call<any>("turn.catchup", { sessionKey: "s", topicId, stream, partial });
      same(rust.frame, bun.frame);
      same(rust.replayed, bun.replayed);
      same(rust.tails, bun.tails);
    }
  });
});

describe("the pure rules", () => {
  test("empty turns, the wipe, the headstone, the verdicts, billing, final text", async () => {
    const messages = [
      {}, { role: "user", content: "" }, { role: "assistant", content: "  " }, { role: "assistant", content: "hi" },
      { content: "(no content)" }, { content: " No response requested. " }, { content: "it says No response requested." },
      { thinking: "x" }, { toolCalls: [] }, { toolCalls: "[]" }, { toolCalls: "[1]" }, { toolCalls: "not json" }, { toolCalls: "{}" },
      { blocks: [{ kind: "text", text: "(no content)" }] }, { blocks: [{ kind: "woken" }] }, { blocks: [{ kind: "woken" }, { kind: "text", text: "" }] },
      { blocks: [{ kind: "tool" }] }, { blocks: "[null]" }, { blocks: "nope" }, { media: ["a.png"] }, { media: "null" },
    ];
    const texts = ["(no content)", " No response requested.\n", "other", "", "\ufeff(no content)\u00a0"];
    const threads = [
      { messages: [] }, { messages: [{ role: "user" }, { role: "assistant", content: "" }] },
      { messages: [{ role: "user" }, { role: "assistant", content: "work" }] },
      { messages: [{ role: "user" }, { role: "user" }] }, { messages: [{ role: "user" }], rows: 3 }, { messages: [{ role: "user" }], rows: 0 },
    ];
    const now = Date.parse("2026-03-01T10:00:00.000Z");
    const headstonePrefix = recorded.take("headstone prefix");
    const row = { role: "assistant", content: `${headstonePrefix} x`, toolCallsJson: null as string | null, blocksJson: '[{"kind":"error","text":"x"}]' as string | null, timestamp: "2026-03-01T09:59:00.000Z", partial: false };
    const rows = [
      null, row, { ...row, role: "user" }, { ...row, partial: true }, { ...row, content: "answer" }, { ...row, toolCallsJson: "[]" },
      { ...row, toolCallsJson: "[1]" }, { ...row, toolCallsJson: "broken" }, { ...row, blocksJson: null }, { ...row, blocksJson: "[]" },
      { ...row, blocksJson: '[{"kind":"tool"}]' }, { ...row, blocksJson: "{" }, { ...row, timestamp: "no" },
      { ...row, timestamp: "2026-03-01T09:57:59.999Z" }, { ...row, timestamp: "2026-03-01T09:58:00.000Z" }, { ...row, timestamp: "2026-03-01T10:00:01.000Z" },
    ];
    const timelines = [
      null, [], [{ kind: "text", text: "a" }], [{ kind: "error", text: "b" }], [{ kind: "tool", toolCall: { error: "Interrotto: x" } }],
      [{ kind: "tool", toolCall: { error: "[comando interrotto: x" } }, { kind: "text", text: "a" }], [{ kind: "tool", toolCall: { error: "exit 1, Interrotto, y" } }],
      [{ kind: "text", text: "a" }, { kind: "tool", toolCall: {} }],
    ];
    const errors = ["Your credit balance is too low", "purchase more credits", "purchase credits", "Plans & Billing", "API error 402 now", "HTTP 4020", "xHTTP 402", "Payment Required", "Billing verification failed. Billing Issue.", "API 400"];
    const histories = [
      null, [], [{ role: "user", content: "a" }], [{ role: "assistant", content: " " }], [{ role: "assistant", content: "done" }],
      [{ role: "assistant", content: [{ type: "text", text: "pre" }, { type: "tool_use" }, { type: "text", text: "a" }, { type: "text", text: "b" }] }],
      [{ role: "assistant", content: [{ type: "tool_use" }] }], [{ role: "assistant", content: 3 }],
    ];
    const dates = ["2026-03-01T09:59:00.000Z", "2026-03-01", "2026-03-01T09:59:00+02:00", "2026-03-01 09:59:00", "2024-02-29T23:59:59.9Z", "2026-02-30T00:00:00Z", "nope", ""];
    const rust = await driver.call<any>("turn.pure", { messages, texts, threads, rows, now, timelines, errors, histories, dates });
    same(rust.empty, recorded.take("empty"));
    same(rust.sentinel, recorded.take("sentinel"));
    same(rust.wipe, recorded.take("wipe"));
    same(rust.headstone, recorded.take("headstones"));
    same(rust.blocks, recorded.take("interrupted blocks"));
    same(rust.billing, recorded.take("billing"));
    same(rust.history, recorded.take("history"));
    same(rust.dates, recorded.take("dates"));
    same(rust.paging, [paging.HISTORY_FIRST_PAGE, recorded.take("history page max bytes"), paging.HISTORY_FETCH_ALL, paging.OLDER_STAGE_SCREENS, paging.OLDER_MERGE_SCREENS]);
  });

  test("what a finalized turn still hears", async () => {
    const names = ["onTextDelta", "onThinkingDelta", "onDone", "onError", "onToolStart", "onToolArgsUpdate", "onToolExecStart", "onToolActivity", "onToolUpdate", "onToolResult", "onToolUsage", "onUserInputRequired", "onSubAgentUpdate", "onCompaction", "onContextSize", "onUsage", "onRetry", "onPlan", "onSomethingNew"];
    const lane = ["onTextDelta", "onThinkingDelta", "onDone", "onError"];
    for (const finalized of [false, true]) {
      const bun = recorded.take("guard");
      same(await driver.call("turn.guard", { names, lane, finalized }), bun);
    }
  });

  test("the column codec, both directions", async () => {
    const texts = [null, "", "short", "x".repeat(511), "x".repeat(512), "è🙂".repeat(300), "🙂".repeat(255), "🙂".repeat(256),
      `[{"kind":"dispatched-envelope","c":"${"y".repeat(600)}"}]`, `[{"kind":"text","text":"${"y".repeat(600)}"}]`, '{"movedOutput":{}}'];
    const bunEncoded = texts.map((t) => encodeCol(t));
    const blobs = bunEncoded.filter((v): v is Uint8Array => v instanceof Uint8Array).map((v) => Buffer.from(v).toString("base64"));
    const rust = await driver.call<any>("turn.blob", { texts, blobs });
    same(rust.decoded, bunEncoded.filter((v) => v instanceof Uint8Array).map(decodeCol));
    expect(rust.encoded.map((e: any) => (e === null ? "null" : "blob" in e ? "blob" : "text"))).toEqual(bunEncoded.map((v) => (v == null ? "null" : typeof v === "string" ? "text" : "blob")));
    expect(rust.encoded.map((e: any) => (e === null ? null : e.blob ? decodeCol(Buffer.from(e.blob, "base64")) : e.text))).toEqual(texts);
  });

  test("a corrupt blob is an error on both", async () => {
    const bad = Buffer.from("not zstd at all");
    expect(() => decodeCol(bad)).toThrow();
    await expect(driver.call("turn.blob", { blobs: [bad.toString("base64")] })).rejects.toThrow();
  });
});

describe("on the same database", () => {
  let count = 0;
  /** Runs the driver on a copy of the fixture: its answer and what it leaves are held to Bun's. */
  async function twice(seed: (db: Database) => void, op: string, args: object, tables: string[] = ["messages"]) {
    const source = join(root, `db-${++count}`);
    const db = new Database(source);
    seed(db);
    db.close();
    copyFileSync(source, `${source}-rust`);
    // The seeds stamp rows with `datetime('now')`: the clock of the run is not compared.
    const read = (d: Database) => tables.map((table) => d.query(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row: any) => Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? ["blob", decodeCol(v)] : typeof v === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? "NOW" : v]),
    )));
    const was = recorded.take(`database ${op}`);
    const rust = await driver.call(op, { ...args, db: `${source}-rust` });
    const theirs = new Database(`${source}-rust`);
    expect(read(theirs)).toEqual(was.left);
    theirs.close();
    same(rust, was.answer);
  }

  const messages = `CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, sort_order INTEGER,
    partial INTEGER, end_reason TEXT, latency_ms INTEGER, timestamp TEXT, client_message_id TEXT);
    CREATE UNIQUE INDEX one_key ON messages (session_key, client_message_id) WHERE client_message_id IS NOT NULL;`;
  const long = "z".repeat(700);
  const tool = (error?: string) => ({ kind: "tool", toolCall: { id: "t", ...(error ? { error } : {}) } });
  const rows: Array<[string, string, unknown]> = [
    ["cut-on-tool", "assistant", [{ kind: "text", text: long }, tool()]],
    ["spoke-last", "assistant", [tool(), { kind: "text", text: "done" }]],
    ["explained", "assistant", [{ kind: "error", text: "x" }, tool()]],
    ["person", "user", [tool()]],
    ["interrupted", "assistant", [tool("Interrotto: x"), { kind: "text", text: long }]],
    ["on-purpose", "assistant", [tool("Interrotto, y")]],
    ["empty", "assistant", []],
    ["corrupt", "assistant", "{nterrotto"],
    ["none", "assistant", null],
  ];
  function seedRows(db: Database) {
    db.exec(messages);
    db.exec(`CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER); CREATE TABLE retirements (ref_id TEXT, kind TEXT, retired_at TEXT);
      CREATE TABLE activity_log (category TEXT, timestamp TEXT, metadata TEXT);`);
    rows.forEach(([id, role, blocks], n) => db.query("INSERT INTO messages (id, session_key, role, content, blocks, sort_order, partial, timestamp) VALUES (?, ?, ?, '', ?, ?, 0, datetime('now'))")
      .run(id, id, role, blocks === null ? null : encodeCol(typeof blocks === "string" ? blocks : JSON.stringify(blocks))!, n));
    db.query("INSERT INTO activity_log VALUES ('stream', datetime('now'), ?)").run(JSON.stringify({ cause: "stall", messageId: "on-purpose" }));
  }

  test("a turn cut on a tool is explained, once", async () => {
    const sessions = [...rows.map((r) => r[0]), "cut-on-tool", "missing"];
    await twice(seedRows, "turn.truncated", { sessions }, );
  });

  test("the mute turns get their verdict, those stopped on purpose do not", async () => {
    const bunRules = recorded.take("repair rules");
    await twice(seedRows, "turn.repair", { text: "why", ...bunRules }, );
  });

  test("the key of a send", async () => {
    const seed = (db: Database) => { db.exec(messages); db.exec("INSERT INTO messages (id, session_key, client_message_id) VALUES ('m1','s','k')"); };
    for (const [session, key, error] of [["s", "k", "UNIQUE constraint failed: messages.session_key, messages.client_message_id"], ["s", "k", "other"], ["s", "nope", "other"], ["x", "k", ""], ["s", null, "UNIQUE constraint failed: messages.session_key, messages.client_message_id"]] as const) {
      await twice(seed, "turn.key", { session, key, error }, );
    }
  });

  test("the author of a message and the words for it", async () => {
    const seed = (db: Database) => db.exec(`CREATE TABLE devices (id TEXT, person_id TEXT, revoked_at TEXT); CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
      CREATE TABLE people (id TEXT, display_name TEXT, revoked_at TEXT);
      INSERT INTO devices VALUES ('device-abcdefghij','p1',NULL), ('device-noname','p2',NULL); INSERT INTO installation_owners VALUES ('p0',1);
      INSERT INTO people VALUES ('p1','Person One',NULL), ('p2',NULL,NULL), ('p0','Gone','yes');`);
    const devices = ["device-abcdefghij", "device-noname", "unknown-device-id", null];
    const people = { "device-abcdefghij": "p1", "device-noname": "p2", "unknown-device-id": "p0", "": "p0" };
    await twice(seed, "turn.author", { devices, people }, ["people"]);
  });

  test("may this turn start: person, paused project, running project, unknown topic", async () => {
    const source = join(root, "full");
    mkdirSync(source);
    const db = migratedDatabase(join(source, "topics.db"));
    const now = Date.UTC(2026, 0, 15);
    db.exec(`INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES
      ('held','a','a','sa','/p/held','x','x'), ('free','b','b','sb','/p/free','x','x'), ('bare','c','c','sc',NULL,'x','x')`);
    const folders = recorded.take("folder ids");
    db.query("INSERT INTO project_quota (project_id, paused_at, updated_at) VALUES (?, ?, ?)").run(folders["/p/held"], new Date(now).toISOString(), new Date(now).toISOString());
    const asks = ["held", "free", "bare", "absent", null].flatMap((topic) => [{ topic }, { topic, source: "boot-resume" }, { topic, source: "agent-spawn" }]);
    const rust = await driver.call("turn.gate", { db: db.filename, now, asks, brake: { paused: [folders["/p/held"]], folders } });
    same(rust, recorded.take("turn gate"));
    db.close();
  });

  test("the answer of a turn nobody followed is written on its row", async () => {
    const cases = [
      { end: "closed-outside", startedAt: undefined, missing: " tail" },
      { end: "cut-by-restart", startedAt: Date.parse("2026-01-01T00:00:00.000Z"), missing: "tail" },
      { end: "closed-outside", startedAt: Date.parse("2020-01-01T00:00:00.000Z"), missing: "tail" },
      { end: "stopped", startedAt: undefined, missing: "tail" },
      { end: "closed-outside", startedAt: undefined, missing: "" },
    ];
    for (const c of cases) for (const last of ["text", "tool"]) {
      const blocks = [last === "text" ? { kind: "text", text: "half" } : { kind: "tool", toolCall: { id: "t" } }];
      const seed = (db: Database) => {
        db.exec(messages);
        db.query("INSERT INTO messages (id, session_key, role, content, sort_order, partial, end_reason, latency_ms, timestamp) VALUES ('r','s','assistant','half',1,0,?,NULL,'2025-12-31T00:00:00.000Z')").run(c.end);
        // A report written whole after it, and the turn starting now.
        db.exec("INSERT INTO messages (id, session_key, role, content, sort_order, partial, end_reason) VALUES ('report','s','assistant','x',2,0,'done'), ('open','s','assistant','',3,1,NULL)");
      };
      await twice(seed, "turn.stray", { session: "s", text: "half tail", startedAt: c.startedAt, missing: c.missing, blocks: { r: blocks } }, );
    }
  });
});

describe("headless turns", () => {
  test("the request of each leg and the end it reports", async () => {
    let n = 0;
    for (const leg of ["turn", "reattach", "woken"]) for (const status of [200, 409, 500, undefined]) {
      for (const extra of [{}, { contextMode: "lean", dispatchedFor: ["c1"], provider: "topics", dispatched: true, wokenSource: [{ source: "monitor", label: "l" }] }]) {
        const deposit = n % 2 ? { end: "cancelled", cause: "stall", detail: "d" } : undefined;
        const args = { leg, status, deposit, sessionKey: `headless-${++n}`, content: "do it", chunks: [": ping\n\n", "data: x\n\n", "data: [DONE]\n\n"], ...extra };
        const rust = await driver.call<any>("turn.headless", args);
        const theirs = recorded.take("headless");
        same(rust.end, theirs.end);
        expect(rust.sent).toEqual(theirs.sent);
      }
    }
  }, 30_000);
});
