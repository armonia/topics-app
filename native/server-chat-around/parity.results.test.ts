/**
 * The tool results modules in Rust against the Bun functions, on the same
 * inputs, errors included.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.results.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCol, encodeCol } from "../../shared/message-blob";
import { parseToolCallDetail } from "../../shared/tool-call-detail";
import { leanBlocks } from "../../shared/lean-tool-call";
import * as store from "../../server/lib/tool-output-store";
import * as times from "../../server/lib/tool-call-times";
import * as finalize from "../../server/lib/tool-finalize-status";
import * as grants from "../../server/lib/tool-grants";
import { mergeReattachedRow, replayedView } from "../../server/routes/reattachMerge";
import { capLiveToolTail } from "../../server/lib/live-tool-tail";
import { missingFinalText, nativeResultText } from "../../server/lib/final-text-tail";
import * as crash from "../../server/routes/crashedTurnNotice";
import { createBlockPersistThrottle } from "../../server/lib/block-persist-throttle";
import { endReattachLeg, finalizeStaleRow } from "../../server/lib/closed-outside";
import { attribuisciMedia } from "../../server/lib/media-ownership";
import { drawnPathsOf, jpegOrientation, mediaFileOf, withMediaSizes } from "../../server/lib/media-size";
import { imageShape } from "../../server/services/image-shape";
import { listForProjectGesture, listIfOnlyProjectChat } from "../../server/lib/project-listing";
import { relocateIntoProject } from "../../server/lib/relocate-pane";
import { startDriver } from "./driver";

const driver = startDriver();
const root = mkdtempSync(join(tmpdir(), "parity-results-"));
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

/** What Rust answered, with the error as an answer of its own. */
const rust = async (fn: string, ...args: unknown[]) => {
  const answer = await driver.ask("results", fn, ...args);
  return "err" in answer ? { threw: true } : answer.ok;
};
/** Bun's answer as it would travel: JSON, lone surrogates as SQLite would store them. */
const wire = (value: unknown): unknown =>
  value === undefined ? null : JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "string" ? v.toWellFormed() : v)));
const bun = (run: () => unknown): unknown => {
  try {
    return wire(run());
  } catch {
    return { threw: true };
  }
};
async function same(fn: string, run: () => unknown, ...args: unknown[]) {
  const expected = bun(run);
  expect(await rust(fn, ...args), `${fn} ${JSON.stringify(args).slice(0, 300)}`).toEqual(expected as never);
}

const big = (seed: string, n = 3000) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n);
const shell = (id: string, output: string, extra: Record<string, unknown> = {}) => ({
  kind: "tool",
  toolCall: { id, name: "Bash", status: "success", args: { command: "ls" }, detail: { type: "shell", command: "ls", output }, ...extra },
});
/** The verdicts of the real schema for every detail of these blocks. */
const schemaFor = (blocks: unknown[]) =>
  blocks.map((b: any) => b?.toolCall?.detail).filter((d) => d && typeof d === "object" && !Array.isArray(d)).map((detail) => {
    const parsed = parseToolCallDetail(detail);
    return [detail, parsed.ok ? parsed.data : null];
  });

const timeline: unknown[] = [
  { kind: "text", text: "hello" },
  shell("a", big("out"), { result: big("out") }),
  shell("b", big("b"), { result: "a result of its own" }),
  shell("small", "tiny"),
  shell("edge", "x".repeat(store.MIN_MOVED_CHARS)),
  shell("under", "x".repeat(store.MIN_MOVED_CHARS - 1)),
  shell("accents", "è🙂".repeat(400)),
  shell("open", big("o"), { status: "running" }),
  shell("dup", big("d")),
  shell("dup", big("d")),
  shell("", big("e")),
  { kind: "tool", toolCall: { id: "bad", status: "success", detail: { type: "shell", output: big("x") } } },
  { kind: "tool", toolCall: { id: "read", status: "error", detail: { type: "read", filePath: "/x", content: big("c"), extra: big("extra") } } },
  { kind: "tool", toolCall: { id: "noDetail", status: "success", result: big("r") } },
  { kind: "tool", toolCall: { id: "marked", status: "success", movedOutput: { result: 3 }, detail: { type: "shell", command: "ls", output: big("m") } } },
  { kind: "tool" },
  { kind: "tool", toolCall: null },
];

describe("tool output store", () => {
  test("split", async () => {
    for (const blocks of [timeline, [], [{ kind: "text", text: big("t") }], [shell("only", big("z"))]]) {
      await same("split", () => {
        const split = store.splitToolOutputs(blocks as never[]);
        return split ? { blocks: split.blocks, moved: Object.fromEntries(split.moved) } : null;
      }, blocks, schemaFor(blocks));
    }
  });

  test("restore", async () => {
    const split = store.splitToolOutputs(timeline as never[])!;
    const stored = Object.fromEntries(split.moved);
    const refilled = structuredClone(split.blocks) as any[];
    refilled[1].toolCall.detail.output = "text the row got back";
    for (const [blocks, table, only] of [
      [split.blocks, stored, null], [split.blocks, {}, null], [refilled, stored, null], [split.blocks, stored, ["b"]],
    ] as const) {
      await same("restore", () => {
        const copy = structuredClone(blocks) as unknown[];
        const missing = store.restoreToolOutputs(copy, new Map(Object.entries(table)), only ? new Set(only) : undefined);
        return { blocks: copy, missing };
      }, blocks, table, only);
    }
  });

  const migrations = join(import.meta.dir, "../../server/db/migrations");
  const schemaSql = readFileSync(join(migrations, readdirSync(migrations).find((f) => f.endsWith("-message-tool-outputs.sql"))!), "utf8");

  /** Two identical databases: one for Bun, one for Rust. */
  function twins(name: string, fill: (db: Database) => void) {
    const [a, b] = [join(root, `${name}-bun.db`), join(root, `${name}-rust.db`)];
    const db = new Database(a);
    db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, partial INTEGER DEFAULT 0, blocks TEXT)");
    db.run(schemaSql);
    fill(db);
    db.close();
    copyFileSync(a, b);
    return [a, b] as const;
  }
  const column = (v: unknown) => (v == null ? null : typeof v === "string" ? { text: v } : { blob: decodeCol(v) });
  const dump = (path: string) => {
    const db = new Database(path);
    const rows = (db.query("SELECT id, partial, blocks FROM messages ORDER BY id").all() as any[]).map((r) => [r.id, r.partial, column(r.blocks)]);
    const outputs = (db.query("SELECT message_id, body FROM message_tool_outputs ORDER BY message_id").all() as any[]).map((r) => [r.message_id, column(r.body)]);
    const cursor = db.query("SELECT after_id, finished_at IS NOT NULL AS done FROM message_tool_outputs_backfill WHERE id = 1").get();
    db.close();
    return { rows, outputs, cursor };
  };
  const insert = (db: Database, id: string, blocks: unknown[] | string, partial = 0) =>
    db.prepare("INSERT INTO messages (id, session_key, role, partial, blocks) VALUES (?, 's', 'assistant', ?, ?)")
      .run(id, partial, (typeof blocks === "string" ? encodeCol(blocks) : encodeCol(JSON.stringify(blocks))) as never);

  test("a write splits the row, or keeps it whole", async () => {
    const cases: Array<[unknown[] | null, boolean]> = [
      [timeline, true], [timeline, false], [[{ kind: "text", text: "short" }], true],
      [[{ kind: "goal-nudge" }, shell("a", big("m"))], true], [null, true], [[shell("a", big("q"))], true],
    ];
    for (const [i, [blocks, final]] of cases.entries()) {
      const [a, b] = twins(`write-${i}`, (db) => insert(db, "m", []));
      const db = new Database(a);
      const col = store.blocksColumn(blocks as never[], final);
      store.writeSplitRow(db, "m", col, (v) => db.run("UPDATE messages SET blocks = ? WHERE id = ?", [v as never, "m"]));
      db.close();
      const expected = { value: column(col.value), whole: column(col.whole()) };
      const lean = blocks && leanBlocks(blocks as never);
      expect(await rust("writeSplitRow", b, "m", lean, final, schemaFor(blocks ?? []))).toEqual(expected);
      expect(dump(b)).toEqual(dump(a));
    }
  });

  test("when the output cannot be stored the row is written whole", async () => {
    const blocks = [shell("a", big("q"))];
    const [a, b] = twins("unstorable", (db) => { insert(db, "m", []); db.run("DROP TABLE message_tool_outputs"); db.run("CREATE TABLE message_tool_outputs (message_id TEXT PRIMARY KEY, body BLOB CHECK (0))"); });
    const db = new Database(a);
    const col = store.blocksColumn(blocks as never[], true);
    store.writeSplitRow(db, "m", col, (v) => db.run("UPDATE messages SET blocks = ? WHERE id = ?", [v as never, "m"]));
    db.close();
    await rust("writeSplitRow", b, "m", blocks, true, schemaFor(blocks));
    expect(dump(b)).toEqual(dump(a));
  });

  test("backfill, reading a column back, splitting one row, and their errors", async () => {
    const rows = [shell("a", big("a"))];
    const [a, b] = twins("backfill", (db) => {
      insert(db, "1", timeline);
      insert(db, "2", "not json ".repeat(200));
      insert(db, "3", rows, 1);
      insert(db, "4", [{ kind: "goal-nudge" }, ...rows]);
      insert(db, "5", rows);
      insert(db, "6", [{ kind: "text", text: "short" }]);
    });
    const all = schemaFor([...timeline, ...rows]);
    for (let step = 0; step < 4; step++) {
      const db = new Database(a);
      const tick = store.backfillToolOutputsTick(db, { maxRows: 2, maxMs: 60_000 });
      db.close();
      expect(await rust("backfill", b, 2, all)).toEqual(tick as never);
      expect(dump(b)).toEqual(dump(a));
    }
    const db = new Database(a);
    const json = JSON.stringify(parsedOf(db, "5"));
    for (const text of [json, "[1]", "movedOutput", '{"movedOutput":1}', '["movedOutput": broken', null]) {
      await same("restoreBlocksJson", () => store.restoreBlocksJson(db, "5", text), a, "5", text);
    }
    db.run("UPDATE message_tool_outputs SET body = 'not json' WHERE message_id = '5'");
    await same("restoreBlocksJson", () => store.restoreBlocksJson(db, "5", json), a, "5", json);
    db.close();

    const [c, d] = twins("one", (db) => insert(db, "m", rows));
    const one = new Database(c);
    store.splitStoredToolOutputs(one, "m");
    store.splitStoredToolOutputs(one, "absent");
    one.close();
    await rust("splitStored", d, "m", all);
    await rust("splitStored", d, "absent", all);
    expect(dump(d)).toEqual(dump(c));
  });

  const parsedOf = (db: Database, id: string) => JSON.parse(decodeCol((db.query("SELECT blocks FROM messages WHERE id = ?").get(id) as any).blocks)!);
});

test("tool call times", async () => {
  const values = [undefined, null, {}, { startedAt: 1 }, { endedAt: 9 }, { startedAt: 2, endedAt: 3, name: "x" }, { startedAt: null }, { startedAt: "soon" }];
  for (const existing of values) {
    for (const incoming of values.slice(2)) await same("keepFirstTimes", () => times.keepFirstTimes(existing as never, incoming as never), existing ?? null, incoming);
  }
  const call = (id: unknown, extra = {}) => ({ id, ...extra });
  const columns = [
    null, "", "not json", "{}", JSON.stringify([call("a", { startedAt: 5 }), call("b", { endedAt: "x" }), call(7), null]),
    JSON.stringify([{ kind: "tool", toolCall: call("a", { startedAt: 1, endedAt: 2 }) }, { kind: "text" }, null, { kind: "tool" }]),
  ];
  for (const blocks of columns) {
    for (const calls of columns) {
      await same("toolTimesOfRow", () => [...times.toolTimesOfRow(blocks, calls)].sort(([x], [y]) => (x < y ? -1 : 1)).map(([id, t]) => [id, t.startedAt, t.endedAt]), blocks, calls);
    }
  }
});

test("how hanging tools are closed", async () => {
  for (const result of ["", "  \n\u00a0", "boom"]) {
    for (const name of [null, "Bash"]) await same("failedToolText", () => finalize.failedToolText(result, name ?? undefined), result, name);
  }
  for (const reason of ["done", "error", "aborted"] as const) {
    for (const end of [null, { end: "max_tokens" }, { end: "end_turn" }, { end: "aborted", cause: "stall" }, { end: "aborted", cause: "user" }]) {
      for (const msg of [null, "", "broke"]) {
        await same("toolOutcome", () => finalize.toolOutcomeAtTurnEnd(reason, (end ?? undefined) as never, msg ?? undefined), reason, end, msg);
      }
    }
  }
});

test("tool grants: the rule", async () => {
  const names = ["", "  ", "Write", " Write ", "mcp__topics__open_browser", "mcp__topics__review_task", "mcp__gateway__kiwi__search", "mcp__gateway__"];
  const patterns = ["", "*", " * ", "Write", "mcp__gateway__*", "mcp__topics__review_task", "Wri*", "a*b"];
  for (const name of names) {
    for (const pattern of patterns) await same("grantMatches", () => grants.grantMatches(pattern, name), pattern, name);
    for (const list of [[], patterns.slice(0, 3), patterns]) await same("decideGrant", () => grants.decideGrant({ toolName: name, patterns: list }), name, list);
  }
});

test("tool grants: the table", async () => {
  const { initDatabase, closeDatabase, getDatabase } = await import("../../scripts/lib/db/db");
  const base = join(import.meta.dir, "../..");
  mkdirSync(join(root, "grants"), { recursive: true });
  closeDatabase();
  initDatabase(base, join(root, "grants"));
  const rustDb = join(root, "grants-rust.db");
  const twin = new Database(rustDb);
  twin.run((getDatabase().query("SELECT sql FROM sqlite_master WHERE name = 'tool_grants'").get() as any).sql);
  twin.close();
  for (const pattern of ["Write", " Write ", "*", "", "mcp__gateway__*"]) {
    await same("addGrant", () => grants.addToolGrant(pattern, "s"), rustDb, pattern, "s", Date.now());
    await Bun.sleep(3);
  }
  const rows = (list: unknown) => (list as any[]).map((g) => [g.pattern, g.createdBySession, typeof g.createdAt]);
  expect(rows(await rust("listGrants", rustDb))).toEqual(rows(grants.listToolGrants()));
  for (const pattern of ["Write", "Write", " mcp__gateway__* "]) await same("removeGrant", () => grants.removeToolGrant(pattern), rustDb, pattern);
  closeDatabase();
  // No table yet: no rule, and nothing written.
  const empty = join(root, "empty.db");
  new Database(empty).close();
  expect(await rust("listGrants", empty)).toEqual([]);
  expect(await rust("addGrant", empty, "Write", null, 0)).toBe(false);
  expect(await rust("removeGrant", empty, "Write")).toBe(false);
});

test("live tail and final text", async () => {
  for (const tail of ["", "abc", "x".repeat(16 * 1024), "y".repeat(16 * 1024 + 5), "è".repeat(9000), "a" + "🙂".repeat(5000)]) {
    await same("capTail", () => capLiveToolTail(tail), tail);
  }
  const tool = { kind: "tool", toolCall: {} };
  const timelines = [[], [{ kind: "text", text: "Hel" }], [{ kind: "text", text: "Before" }, tool, { kind: "text", text: "Fi" }, { kind: "text", text: "nal" }], [tool]];
  for (const content of ["", "Hel", "Before", "BeforeFinal"]) {
    for (const blocks of timelines) {
      for (const final of [null, "", "  ", "Hello", "Final answer", " Final ", "BeforeFinal and more", "Other"]) {
        await same("missingFinalText", () => missingFinalText(content, blocks as never, final), content, blocks, final);
      }
    }
  }
  for (const provider of [null, "topics", "claude-code"]) {
    for (const message of [null, {}, { result: 3 }, { result: "done" }]) await same("nativeResultText", () => nativeResultText(provider ?? undefined, message as never), provider, message);
  }
});

test("the notice of a crashed turn", async () => {
  const errors = [
    "", "   ", "boom", "12 | const a = 1;\n     ^\nReferenceError: x is not defined\n at y", "12 |\n^^^", "  spaced\t\tout  ", "x".repeat(400),
    "a".repeat(198) + "🙂".repeat(3), "\n\nsecond line", "\u00a0\u2028odd\ufeff spaces",
  ];
  for (const error of errors) await same("shortErrorDetail", () => crash.shortErrorDetail(error), error);
  const columns = [null, "", "[]", "[1]", "{}", "broken"];
  const rows: any[] = [null];
  for (const content of ["", "  \n", "text"]) {
    for (const toolCallsJson of columns) for (const blocksJson of columns) rows.push({ content, toolCallsJson, blocksJson });
  }
  for (const row of rows) {
    await same("crashedTurnNotice", () => crash.crashedTurnNotice(row, "boom"), row, "boom");
    await same("sendFailureNotice", () => crash.sendFailureNotice(row, new Error("no way")), row, "no way");
    await same("rowCarriesWork", () => crash.rowCarriesWork(row), row);
  }
});

test("the merge of a re-adopted row", async () => {
  const tool = (id: string | undefined, extra = {}) => ({ kind: "tool", toolCall: { id, ...extra } });
  const asked = tool("q", { userInputSchema: { a: 1 }, userResponse: "yes" });
  const blockSets: unknown[][] = [
    [], [{ kind: "text", text: "t" }], [asked], [tool("q"), tool("r")], [{ kind: "woken" }, { kind: "ripreso" }, { kind: "text", text: "a" }],
    [{ kind: "error", text: "bad" }], [tool("q", { userResponse: "other" })], [tool(undefined, { userResponse: "u" })], [tool(undefined)],
  ];
  const json = [null, "", "[]", "broken", '{"a":1}', ...blockSets.slice(1, 5).map((b) => JSON.stringify(b))];
  for (const blocksJson of json) {
    for (const blocks of blockSets) {
      await same("replayedView", () => replayedView({ content: "", thinking: null, toolCallsJson: null, blocksJson }, blocks), { content: "", thinking: null, toolCallsJson: null, blocksJson }, blocks);
    }
  }
  await same("replayedView", () => replayedView(null, blockSets[3]!), null, blockSets[3]);
  for (const content of ["", "old text", "  old text  "]) {
    for (const toolCallsJson of [null, "[]", '[{"id":"q"}]', "broken"]) {
      for (const blocksJson of [null, "broken", JSON.stringify([asked, { kind: "text", text: "old text" }]), JSON.stringify(blockSets[4])]) {
        const snapshot = { content, thinking: content ? "why" : null, toolCallsJson, blocksJson };
        for (const produced of [
          { content: "", trackedTools: 0, blocks: [] }, { content: "old", trackedTools: 0, blocks: blockSets[1] },
          { content: "old text", trackedTools: 0, blocks: [] }, { content: "a much newer text", thinking: "new", trackedTools: 2, blocks: blockSets[3] },
          { content: "new", thinking: "", trackedTools: 1, blocks: blockSets[5] },
        ]) {
          for (const phase of ["progress", "final"] as const) {
            await same("merge", () => mergeReattachedRow(snapshot, produced as never, phase), snapshot, produced, phase);
          }
        }
      }
    }
  }
});

test("block persist throttle, the part without timers", async () => {
  const ops: unknown[][] = [
    ["persist", 100, false, 0], ["persist", 150, false, 0], ["persist", 200, false, 0], ["persist", 201, false, 0], ["flush", 0], ["flush", 0],
    ["persist", 1, true, 1], ["persist", 2000, false, 0], ["persist", 2001, false, 0], ["flush", 1], ["flush", 0], ["persist", 2002, false, 0], ["dispose"], ["flush", 0],
  ];
  let failures = 0;
  const throttle = createBlockPersistThrottle({ write: () => { if (failures > 0) { failures--; throw new Error("boom"); } } });
  const log = ops.map((op) => {
    let ok = true;
    try {
      if (op[0] === "persist") { failures = op[3] as number; throttle.persist(op[1] as number, op[2] as boolean); }
      else if (op[0] === "dispose") throttle.dispose();
      else { failures = op[1] as number; throttle.flush(); }
    } catch {
      ok = false;
    }
    return [ok, throttle.hasPending(), throttle.stats.writes, throttle.stats.deferred];
  });
  throttle.dispose();
  expect(await rust("throttle", ops)).toEqual(log as never);
});

test("a row closed from outside", async () => {
  const fill = (path: string) => {
    const db = new Database(path);
    db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, partial INTEGER, blocks TEXT, content TEXT, streamed_at TEXT, end_reason TEXT, latency_ms INTEGER, sort_order INTEGER)");
    const add = (id: string, blocks: unknown, partial: number, endReason: string | null, latency: number | null, order: number) =>
      db.run("INSERT INTO messages VALUES (?, ?, 'assistant', ?, ?, 'c', 'now', ?, ?, ?)", [id, id[0]!, partial, blocks as never, endReason, latency, order]);
    add("a1", encodeCol(JSON.stringify([{ kind: "text", text: big("long") }])), 1, null, null, 1);
    add("a2", JSON.stringify([{ kind: "error", text: "told" }]), 1, null, null, 2);
    add("a3", "broken", 1, null, null, 3);
    add("a4", null, 0, "done", null, 4);
    add("b1", JSON.stringify([]), 0, "done", 5, 1);
    add("b2", JSON.stringify([{ kind: "text", text: "report" }]), 0, "done", null, 2);
    db.close();
  };
  const [a, b] = [join(root, "closed-bun.db"), join(root, "closed-rust.db")];
  fill(a);
  fill(b);
  const dump = (path: string) => {
    const db = new Database(path);
    const rows = (db.query("SELECT * FROM messages ORDER BY id").all() as any[]).map((r) => ({ ...r, blocks: r.blocks == null || typeof r.blocks === "string" ? r.blocks : { blob: decodeCol(r.blocks) } }));
    db.close();
    return rows;
  };
  const interruption = { text: "⚠️ Response timed out ", cause: "stall", at: "2026-01-01T00:00:00.000Z" } as const;
  for (const [id, marker] of [["a1", null], ["a2", "marker"], ["a3", null], ["a4", "m"], ["none", null]] as const) {
    const db = new Database(a);
    finalizeStaleRow(db, { messageId: id, marker, interruption });
    db.close();
    await rust("finalizeStaleRow", b, id, marker, interruption);
    expect(dump(b)).toEqual(dump(a));
  }
  for (const [session, says, topic] of [["a", "open", "t"], ["b", "open", "t"], ["b", "idle", "t"], ["a", "unknown", null], ["a", null, "t"], ["z", null, "t"]] as const) {
    const db = new Database(a);
    const frames: unknown[] = [];
    const out = await endReattachLeg(
      { db, getTopicBySessionKey: () => (topic ? { id: topic } : null), broadcastToAll: (m) => frames.push(m) },
      session,
      says ? { brokerTurnState: async () => says } : undefined,
    );
    db.close();
    expect(await rust("endReattachLeg", b, session, says, topic)).toEqual({ out, frames } as never);
    expect(dump(b)).toEqual(dump(a));
  }
});

test("whose media a file is", async () => {
  const candidates = ["/m/empty-state-light.png", "/m/x.png", "/m/shot-12.png", "/other/named-by-path.bin", "/m/dir/"];
  const tools = [
    [], [{ name: "shot", args: { path: "/m/shot-12.png" } }], [{ result: "saved x.png and empty-state-light.png" }],
    [{ name: "w", args: { n: 1.5, deep: ["/other/named-by-path.bin", "/m/x.png"] }, result: "dir" }], [{}],
  ];
  for (const t of tools) await same("attribute", () => attribuisciMedia(candidates, t), candidates, t);
  await same("attribute", () => attribuisciMedia([], tools[1]!), [], tools[1]);
});

test("picture sizes", async () => {
  const uploads = join(root, "uploads");
  const media = join(root, "media");
  mkdirSync(uploads, { recursive: true });
  mkdirSync(media, { recursive: true });
  const png = (w: number, h: number) => {
    const b = Buffer.alloc(33);
    b.writeUInt32BE(0x89504e47, 0);
    b.writeUInt32BE(0x0d0a1a0a, 4);
    b.writeUInt32BE(13, 8);
    b.write("IHDR", 12, "latin1");
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  const jpeg = (orientation: number, order: "II" | "MM" = "MM") => {
    const le = order === "II";
    const tiff = Buffer.alloc(26);
    tiff.write(order, 0, "latin1");
    le ? tiff.writeUInt32LE(8, 4) : tiff.writeUInt32BE(8, 4);
    le ? tiff.writeUInt16LE(1, 8) : tiff.writeUInt16BE(1, 8);
    le ? tiff.writeUInt16LE(0x0112, 10) : tiff.writeUInt16BE(0x0112, 10);
    le ? tiff.writeUInt16LE(orientation, 18) : tiff.writeUInt16BE(orientation, 18);
    const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
    const app1 = Buffer.from([0xff, 0xe1, 0, body.length + 2]);
    const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, 2, 88, 3, 32, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, body, sof, Buffer.from([0xff, 0xd9])]);
  };
  const files: Record<string, Buffer> = {
    [join(uploads, "shot.png")]: png(1600, 900), [join(media, "turned.jpg")]: jpeg(6), [join(media, "little.jpg")]: jpeg(8, "II"),
    [join(media, "flat.jpg")]: jpeg(1), [join(media, "broken.png")]: Buffer.from("nope"), [join(root, "outside.png")]: png(2, 2),
  };
  for (const [path, bytes] of Object.entries(files)) writeFileSync(path, bytes);
  const jpegs = [...Object.values(files), jpeg(9), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 2]), jpeg(6).subarray(0, 20), Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0, 0])];
  for (const bytes of jpegs) await same("jpegOrientation", () => jpegOrientation(bytes), [...bytes]);

  const shapes = Object.fromEntries(Object.keys(files).map((f) => [f, imageShape(f)]));
  const prefixes = [uploads + "/", media + "/"];
  const rules = { uploadsDir: uploads, isPathAllowed: (f: string) => prefixes.some((p) => f.startsWith(p)) };
  for (const path of ["/uploads/shot.png", "/uploads/../outside.png", "/uploads/", "/uploads/a/../../x", "/uploads//shot.png", "relative.png", join(media, "flat.jpg"), join(root, "outside.png"), `${media}/../outside.png`]) {
    await same("mediaFileOf", () => mediaFileOf(path, rules), path, uploads, prefixes);
  }
  const content = [
    `MEDIA:${join(media, "turned.jpg")}\nMEDIA:/uploads/shot.png MEDIA:/x/voice.ogg\u00a0tail`,
    `[Attached file:  ${join(media, "little.jpg")} ] and ![alt](uploads/shot.png) ![b]( </tmp/a.GIF> ) ![c](https://x/y.png) ![d](/elsewhere/z.png) ![e](DATA:x.png) [f](/tmp/a%20take.mp4) [g](/api/media?path=%2Ftmp%2Fb.webm) [h](/api/x.mp4) [i](https://x/y.mp4) [l](uploads/c.mov) ![m](/srv/d.m4v)`,
    "nothing here",
  ];
  const messages = [
    { content: content[0] }, { content: content[1] }, { content: content[2] }, {},
    { blocks: [{ kind: "text", text: `MEDIA:${join(media, "flat.jpg")}` }, { kind: "tool", text: "MEDIA:/uploads/shot.png" }, null, { kind: "thinking", text: content[1] }], media: ["/uploads/shot.png", 3, join(media, "broken.png"), "/uploads/shot.png"], id: "m", keep: true },
  ];
  for (const message of messages) {
    await same("imagePaths", () => drawnPathsOf(message), message);
    await same("withMediaSizes", () => withMediaSizes(message, rules), message, uploads, prefixes, shapes);
  }
});

test("the chat that keeps its project in the sidebar", async () => {
  const path = join(root, "listing.db");
  const db = new Database(path);
  db.run("CREATE TABLE tasks (topic_id TEXT, assigned_topic_id TEXT)");
  db.run("INSERT INTO tasks VALUES ('card', NULL), (NULL, 'assigned')");
  const topics: any[] = [
    { id: "me", projectPath: "/p" }, { id: "card", projectPath: "/card" }, { id: "assigned", projectPath: "/p3" },
    { id: "moved", projectPath: "/moved", adoptedBy: "x" }, { id: "sub", projectPath: "/sub", subagentOf: "y" }, { id: "other", projectPath: "/two" },
    { id: "gone", projectPath: "/gone", archived: true }, { id: "alone", projectPath: "/alone", standalone: true },
  ];
  const deps = { db, topicIdsInProject: (p: string) => topics.filter((t) => t.projectPath === p).map((t) => t.id), getTopicById: (id: string) => topics.find((t) => t.id === id) ?? null };
  const subjects = [
    {}, { projectPath: "" }, ...["/p", "/card", "/p3", "/moved", "/sub", "/two", "/gone", "/alone", "/empty"].map((projectPath) => ({ projectPath })),
    { projectPath: "/empty", listed: true }, { projectPath: "/empty", archived: true }, { projectPath: "/empty", standalone: 1 }, { projectPath: "/empty", subagentOf: "z" },
    { projectPath: "/empty", id: "card" },
  ];
  for (const extra of subjects) {
    const topic = { id: "me", ...extra };
    for (const gesture of [false, true]) {
      await same("listProject", () => {
        const copy = { ...topic } as any;
        const marked = gesture ? listForProjectGesture(deps, copy) : listIfOnlyProjectChat(deps, copy);
        return { marked, topic: copy };
      }, path, topics, topic, gesture);
    }
  }
  db.close();
});

test("relocating panes into a project", async () => {
  const appStore = {
    panes: { "terminal:1": { id: "terminal:1", type: "terminal", scrollOffset: 4 }, "browser:t": { id: "browser:t" }, t: { id: "t" }, "chat:u": { id: "chat:u" }, keep: { id: "keep" }, "9": { id: "9" } },
    groups: { g: { paneIds: ["terminal:1", "keep", "chat:u"] }, h: {}, i: null }, tombstones: { old: 1 }, other: 1.5,
  };
  const request = { panes: [{ id: "terminal:1" }, { id: "browser:t" }, { id: "ghost" }, { id: "declared", fallback: { id: "declared", type: "terminal" } }], chatTopicIds: ["t", "u", "t"] };
  const states: Array<[string | null, string | null]> = [
    [JSON.stringify(appStore), null], [null, null], ["broken", "broken"], ["0", "null"], ["[1]", "[]"], ['{"tombstones":3,"panes":{"t":{"id":"t"}}}', '{"nonChatPanes":[{"id":"declared"}],"openChatTopicIds":["u"],"x":1}'],
    ["5", null], [JSON.stringify(appStore), '"text"'],
  ];
  const dir = "/work/pròject🙂";
  const { projectPanesKey } = await import("../../shared/project-keys");
  for (const [i, [app, membership]] of states.entries()) {
    const [a, b] = [join(root, `relocate-${i}-bun.db`), join(root, `relocate-${i}-rust.db`)];
    const db = new Database(a);
    db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
    db.run("INSERT INTO ui_state VALUES ('unrelated', '1', 1, 7, NULL)");
    if (app !== null) db.run("INSERT INTO ui_state VALUES ('pane-store-v2', ?, 1, 2, NULL)", [app]);
    if (membership !== null) db.run("INSERT INTO ui_state VALUES (?, ?, 1, 3, NULL)", [projectPanesKey(dir), membership]);
    db.close();
    copyFileSync(a, b);
    const dump = (path: string) => {
      const d = new Database(path);
      const rows = d.query("SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key").all();
      d.close();
      return rows;
    };
    const now = 1_700_000_000_000;
    const clock = Date.now;
    const run = () => {
      const d = new Database(a);
      const frames: unknown[] = [];
      Date.now = () => now;
      try {
        return { out: relocateIntoProject(d, (m) => frames.push(m), structuredClone(request), dir), frames };
      } finally {
        Date.now = clock;
        d.close();
      }
    };
    await same("relocate", run, b, request, dir, now);
    expect(dump(b)).toEqual(dump(a));
  }
});
