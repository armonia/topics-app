/**
 * The `turn` modules of `native/server-chat` against the Bun code, on the same
 * inputs, errors included. The cases are those of the Bun tests of these files.
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 *   bun test ./native/server-chat/parity/turn.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootHeadlessTurns } from "../../../server/boot/headless-turns";
import { closeDatabase, initDatabase } from "../../../scripts/lib/db/db";
import { MACHINE_STOP_CAUSE_LIST } from "../../../server/lib/abort-cause";
import { NOT_ARCHIVED_SQL } from "../../../server/lib/archived-scope";
import { keyTakenBy, rowStoredUnderKey } from "../../../server/lib/client-message-key";
import { isReusableHeadstone, HEADSTONE_PREFIX, HEADSTONE_WINDOW_MS } from "../../../server/lib/empty-turn-headstone";
import { guardFinalizedTurn } from "../../../server/lib/finalized-turn-guard";
import { appendInterruptedVerdict, interruptedTurnBlock, timelineWithInterruptedVerdict } from "../../../server/lib/interrupted-turn-block";
import { autoreDaIdentita, etichettaAutore } from "../../../server/lib/message-author";
import { finalTextOfHistory, writeStrayAnswer } from "../../../server/lib/stray-turn-answer";
import { createStreamActionFeed } from "../../../server/lib/stream-action-feed";
import { asReplayed, buildStreamCatchupFrame, withLiveToolTails } from "../../../server/lib/stream-catchup-frame";
import { _resetTurnBodyFlushers, flushTurnBody, patchLiveTool, patchOpenTool, registerTurnBodyFlush, stopTurnBodyOf } from "../../../server/lib/turn-body-flush";
import { createTurnBodyPersist } from "../../../server/lib/turn-body-persist";
import { armProviderTurnTimeout, armTurnDeadline } from "../../../server/lib/turn-deadline";
import { createTurnLedger, type TurnState } from "../../../server/lib/turn-ledger";
import * as steerBun from "../../../server/lib/turn-steer";
import { spiegaTurnoTroncato, èTroncato } from "../../../server/lib/turno-troncato";
import { bonificaTurniMuti, verdettoDaApporre } from "../../../server/lib/verdetto-turno-interrotto";
import { projectFolderOfTopic, projectIdOfTopic, turnGateForTopic, automation, PERSON } from "../../../server/services/turn-gate";
import { shouldHonorClearMessages } from "../../../shared/clear-messages-policy";
import { BILLING_FAILED_RE, isCreditExhausted } from "../../../shared/credit-exhausted";
import { isEmptyAssistantTurn, isNoContentSentinel } from "../../../shared/empty-turn";
import * as paging from "../../../shared/history-paging";
import { decodeCol, encodeCol } from "../../../shared/message-blob";
import { startDriver } from "./driver";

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

/** A small deterministic generator, so a failing run can be replayed. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 16) % n;
  };
}

describe("the ledger of open turns", () => {
  function bun(ops: any[]) {
    let said: TurnState | null = null;
    const ledger = createTurnLedger({ boot: "b1", onChange: (s) => { said = s; } });
    return ops.map((op) => {
      said = null;
      if (op.do === "set") { ledger.set(op.key, op.source, op.on); return said; }
      if (op.do === "end") { ledger.noteEnd(op.key, { stopped: op.stopped, awaitsHuman: op.awaitsHuman }); return null; }
      if (op.do === "open") return ledger.isOpen(op.key, { ignore: op.ignore });
      if (op.do === "state") return ledger.stateOf(op.key);
      return ledger.snapshot();
    });
  }
  test("random runs of every source, end and query", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed);
      const ops = Array.from({ length: 80 }, () => {
        const key = ["a", "b", "c"][r(3)]!;
        const source = ["route", "cli", "boot"][r(3)]!;
        const kind = ["set", "set", "set", "end", "open", "state", "snapshot"][r(7)]!;
        return { do: kind, key, source, on: r(2) === 0, stopped: r(4) === 0, awaitsHuman: r(4) === 0, ignore: r(2) ? [source] : [] };
      });
      same(await driver.call("turn.ledger", { boot: "b1", ops }), bun(ops));
    }
  });
});

describe("a message queued into a running turn", () => {
  function bun(ops: any[]) {
    steerBun.resetTurnSteer();
    const log: unknown[] = [];
    steerBun.setSteerSink({
      taken: (k, i) => log.push(["taken", k, i.text]),
      returned: (k, i) => log.push(["returned", k, i.text]),
    });
    const targets: steerBun.SteerTarget[] = [];
    const ids: string[] = [];
    const real = (id: string) => ids[Number(id.split("-")[1]) - 1] ?? id;
    const meta = { key: null, dispatched: false, dispatchedFor: [], author: null, into: null };
    for (const op of ops) {
      let out: unknown = null;
      const target = targets[op.target];
      const items = (op.items ?? []).map((i: any) => ({ ...i, id: real(i.id), meta }));
      if (op.do === "open") targets.push(steerBun.openSteerTarget(op.key));
      else if (op.do === "offer") { const item = steerBun.offerSteer(op.key, op.text, meta); if (item) ids.push(item.id); out = item?.text ?? null; }
      else if (op.do === "forward") target?.forwardTo((i) => log.push(["forward", i.text]));
      else if (op.do === "take") out = target?.take() ?? null;
      else if (op.do === "close") target?.close({ stoppedByPerson: op.stoppedByPerson, journalLost: op.journalLost });
      else if (op.do === "taken") steerBun.steerTaken(op.key, items);
      else if (op.do === "left") steerBun.steerLeftByHost(op.key, items, op.stoppedByPerson);
      else if (op.do === "message") steerBun.noteSteerMessage(op.key, real(op.id), op.messageId);
      else if (op.do === "failed") steerBun.noteSteerFailed(op.key, real(op.id));
      else out = steerBun.steerState(op.key, real(op.id));
      log.push(["=", out]);
    }
    return log;
  }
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
      same(await driver.call("turn.steer", { ops }), bun(ops));
    }
  });
});

describe("the body of a live turn reaches its row", () => {
  function bun(ops: any[]) {
    const log: unknown[] = [];
    const blocks: any[] = [];
    let content = "", thinking = "", fail = false;
    const persist = createTurnBodyPersist({
      sessionKey: "s",
      updateLastMessage: (k, updates, opts) => {
        if (fail) throw new Error("busy");
        log.push(wire([k, updates, opts!.rowId]));
      },
      rowId: () => "row",
      blocks,
      content: () => content,
      thinking: () => thinking,
      trackedTools: () => 0,
      reattachSnapshot: () => null,
    });
    for (const op of ops) {
      content += op.text ?? "";
      thinking += op.thinking ?? "";
      if (op.block) blocks.push(structuredClone(op.block));
      fail = !!op.fail;
      try {
        if (op.do === "request") persist.request(op.withText, op.size, op.force);
        else if (op.do === "flush") persist.flush();
        else if (op.do === "stop") persist.stop();
        else if (op.do === "dispose") persist.dispose();
      } catch (err) { log.push(["threw", (err as Error).message]); }
    }
    persist.dispose();
    return log;
  }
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
      same(await driver.call("turn.persist", { ops }), bun(ops));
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
  function bun(ops: any[]) {
    _resetTurnBodyFlushers();
    const log: string[] = [];
    const handles: Array<() => void> = [];
    for (const op of ops) {
      if (op.do === "register") {
        handles.push(registerTurnBodyFlush(op.key, () => { log.push(`flush ${op.name}`); if (op.fail) throw new Error("busy"); }, {
          rowId: () => { if (op.row === null) throw new Error("no row yet"); return op.row; },
          stop: () => log.push(`stop ${op.name}`),
          patchTool: (id) => log.push(`patch ${op.name} ${id}`),
        }));
      } else if (op.do === "unregister") handles[op.handle]?.();
      else if (op.do === "flush") log.push(`= ${flushTurnBody(op.key)}`);
      else if (op.do === "stopRow") stopTurnBodyOf(op.row);
      else patchLiveTool(op.key, op.tool, {});
    }
    return log;
  }
  test("two writers of a session, a failing one, a turn without its row yet", async () => {
    // One session per row: the order across sessions is that of a map.
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed);
      const ops = Array.from({ length: 40 }, (_, n) => {
        const k = r(3);
        return { do: ["register", "unregister", "flush", "stopRow", "patch"][r(5)]!, key: `s${k}`, name: `w${n}`, row: r(5) === 0 ? null : `row${k}-${r(2)}`, fail: r(5) === 0, handle: r(8), tool: "t1" };
      });
      same(await driver.call("turn.flushers", { ops }), bun(ops));
    }
  });
  test("a patch reaches only a tool that has not returned", async () => {
    const patches = ["running", "waiting_for_input", "success", "error", undefined].map((status) => ({
      blocks: [{ kind: "text", text: "a" }, { kind: "tool", toolCall: { id: "t1", status } }], id: "t1",
    }));
    patches.push({ blocks: [], id: "t1" });
    const bun = patches.map((p) => {
      let got = false;
      patchOpenTool(p.blocks as never, () => { got = true; })(p.id, {});
      return got;
    });
    same((await driver.call<any>("turn.pure", { patches })).open, bun);
  });
});

describe("the inactivity cap", () => {
  function bun(args: any) {
    let now = 0, next: (() => void) | null = null, sleep = 0, expired = false, waiting = false;
    const common = {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => { next = fn; sleep = ms; return 1; },
      clearTimer: () => {},
      onExpired: () => { expired = true; },
    };
    const deadline = args.provider
      ? armProviderTurnTimeout({ ...common, sessionKey: "s", ms: args.ms, isHumanHold: () => waiting })
      : armTurnDeadline({ ...common, ms: args.ms, rearmMs: args.rearmMs, isWaitingForHuman: () => waiting });
    const out: unknown[] = [sleep];
    for (const op of args.ops) {
      if (op.activityAt !== undefined) { const at = now; now = at + op.activityAt; deadline.noteActivity(); now = at; }
      now += sleep;
      waiting = op.waiting;
      (next as unknown as () => void)();
      if (expired) { out.push("expired"); break; }
      out.push(sleep);
    }
    return out;
  }
  test("silence, activity and a person being waited for", async () => {
    for (let seed = 1; seed <= 80; seed++) {
      const r = random(seed);
      const args = {
        provider: seed % 2 === 0, ms: 1000, rearmMs: r(2) ? 300 : undefined,
        ops: Array.from({ length: 12 }, () => ({ waiting: r(3) === 0, ...(r(2) ? { activityAt: r(1000) } : {}) })),
      };
      same(await driver.call("turn.deadline", args), bun(args));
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
      const emitted: unknown[] = [];
      const feed = createStreamActionFeed((p) => emitted.push(p));
      for (const f of frames) feed.observe(wire(f) as never);
      same(await driver.call("turn.feed", { frames }), { emitted, current: feed.current(), size: feed.size() });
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
      const bunStream = {
        ...stream,
        liveToolTails: stream.tails ? new Map(Object.entries(stream.tails)) : undefined,
        replayedBlocks: stream.replayed ? () => stream.replayed : undefined,
      } as never;
      const rust = await driver.call<any>("turn.catchup", { sessionKey: "s", topicId, stream, partial });
      same(rust.frame, buildStreamCatchupFrame({ sessionKey: "s", topicId, stream: bunStream, partial: partial as never }));
      same(rust.replayed, asReplayed(partial as never, bunStream));
      same(rust.tails, withLiveToolTails(partial as never, stream.tails ? new Map(Object.entries(stream.tails)) : undefined));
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
    const row = { role: "assistant", content: `${HEADSTONE_PREFIX} x`, toolCallsJson: null as string | null, blocksJson: '[{"kind":"error","text":"x"}]' as string | null, timestamp: "2026-03-01T09:59:00.000Z", partial: false };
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
    same(rust.empty, messages.map((m) => isEmptyAssistantTurn(m as never)));
    same(rust.sentinel, texts.map(isNoContentSentinel));
    same(rust.wipe, threads.map((t) => shouldHonorClearMessages(t.messages, t.rows)));
    same(rust.headstone, rows.map((r) => isReusableHeadstone(r, now, HEADSTONE_WINDOW_MS)));
    same(rust.blocks, timelines.map((t) => {
      const input = { text: "\u26a0\ufe0f  cut  ", cause: "stall" as never, at: "2026-01-01T00:00:00.000Z" };
      return {
        block: interruptedTurnBlock(t as never, input),
        appended: appendInterruptedVerdict(structuredClone(t ?? []) as never, input) ?? null,
        timeline: timelineWithInterruptedVerdict(t as never, input),
        verdict: verdettoDaApporre(t as never, "why"),
        truncated: èTroncato("assistant", t as never),
      };
    }));
    same(rust.billing, errors.map((e) => [isCreditExhausted(400, e), BILLING_FAILED_RE.test(e)]));
    same(rust.history, histories.map(finalTextOfHistory));
    same(rust.dates, dates.map((d) => { const n = Date.parse(d); return Number.isNaN(n) ? null : n; }));
    same(rust.paging, [paging.HISTORY_FIRST_PAGE, paging.HISTORY_PAGE_MAX_BYTES, paging.HISTORY_FETCH_ALL, paging.OLDER_STAGE_SCREENS, paging.OLDER_MERGE_SCREENS]);
  });

  test("what a finalized turn still hears", async () => {
    const names = ["onTextDelta", "onThinkingDelta", "onDone", "onError", "onToolStart", "onToolArgsUpdate", "onToolExecStart", "onToolActivity", "onToolUpdate", "onToolResult", "onToolUsage", "onUserInputRequired", "onSubAgentUpdate", "onCompaction", "onContextSize", "onUsage", "onRetry", "onPlan", "onSomethingNew"];
    const lane = ["onTextDelta", "onThinkingDelta", "onDone", "onError"];
    for (const finalized of [false, true]) {
      let got = "";
      const handler = Object.fromEntries(names.map((n) => [n, () => { got += "live"; }]));
      const guarded = guardFinalizedTurn(handler as never, () => finalized, {
        handlers: Object.fromEntries(lane.map((n) => [n, () => { got += "late"; }])),
        onHeard: () => { got += "heard+"; },
        onDropped: () => { got += "dropped"; },
      }) as unknown as Record<string, () => void>;
      const bun = names.map((n) => {
        got = "";
        guarded[n]!();
        return ({ live: finalized ? "?" : "Live", "heard+late": "Late", "heard+live": "StillHeard", dropped: "Dropped" } as Record<string, string>)[got];
      });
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
  /** Runs `bun` on one copy of the fixture and the driver on another, and compares what is left in them. */
  async function twice(seed: (db: Database) => void, op: string, args: object, bun: (db: Database) => unknown, tables: string[] = ["messages"]) {
    const source = join(root, `db-${++count}`);
    const db = new Database(source);
    seed(db);
    db.close();
    copyFileSync(source, `${source}-rust`);
    const mine = new Database(source);
    const answer = bun(mine);
    const rust = await driver.call(op, { ...args, db: `${source}-rust` });
    const theirs = new Database(`${source}-rust`);
    for (const table of tables) {
      const read = (d: Database) => d.query(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row: any) => Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? ["blob", decodeCol(v)] : v]),
      ));
      expect(read(theirs)).toEqual(read(mine));
    }
    mine.close();
    theirs.close();
    same(rust, answer);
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
    await twice(seedRows, "turn.truncated", { sessions }, (db) => sessions.map((s) => spiegaTurnoTroncato(db, s)));
  });

  test("the mute turns get their verdict, those stopped on purpose do not", async () => {
    await twice(seedRows, "turn.repair", { text: "why", notArchived: NOT_ARCHIVED_SQL, causes: MACHINE_STOP_CAUSE_LIST }, (db) => bonificaTurniMuti(db, "why"));
  });

  test("the key of a send", async () => {
    const seed = (db: Database) => { db.exec(messages); db.exec("INSERT INTO messages (id, session_key, client_message_id) VALUES ('m1','s','k')"); };
    for (const [session, key, error] of [["s", "k", "UNIQUE constraint failed: messages.session_key, messages.client_message_id"], ["s", "k", "other"], ["s", "nope", "other"], ["x", "k", ""], ["s", null, "UNIQUE constraint failed: messages.session_key, messages.client_message_id"]] as const) {
      await twice(seed, "turn.key", { session, key, error }, (db) => ({
        stored: rowStoredUnderKey(db, session, key ?? ""),
        taken: keyTakenBy(new Error(error), db, session, key),
      }));
    }
  });

  test("the author of a message and the words for it", async () => {
    const seed = (db: Database) => db.exec(`CREATE TABLE devices (id TEXT, person_id TEXT, revoked_at TEXT); CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
      CREATE TABLE people (id TEXT, display_name TEXT, revoked_at TEXT);
      INSERT INTO devices VALUES ('device-abcdefghij','p1',NULL), ('device-noname','p2',NULL); INSERT INTO installation_owners VALUES ('p0',1);
      INSERT INTO people VALUES ('p1','Person One',NULL), ('p2',NULL,NULL), ('p0','Gone','yes');`);
    const devices = ["device-abcdefghij", "device-noname", "unknown-device-id", null];
    const people = { "device-abcdefghij": "p1", "device-noname": "p2", "unknown-device-id": "p0", "": "p0" };
    await twice(seed, "turn.author", { devices, people }, (db) => devices.map((deviceId) => ({
      author: autoreDaIdentita(db, { deviceId }), label: etichettaAutore(db, { deviceId }),
    })), ["people"]);
  });

  test("may this turn start: person, paused project, running project, unknown topic", async () => {
    const source = join(root, "full");
    const db = initDatabase(join(import.meta.dir, "../../.."), source);
    const now = Date.now();
    db.exec(`INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES
      ('held','a','a','sa','/p/held','x','x'), ('free','b','b','sb','/p/free','x','x'), ('bare','c','c','sc',NULL,'x','x')`);
    const { projectIdOfFolder } = await import("../../../server/usage/project-folders");
    const folders = { "/p/held": projectIdOfFolder(db, "/p/held"), "/p/free": projectIdOfFolder(db, "/p/free") };
    db.query("INSERT INTO project_quota (project_id, paused_at, updated_at) VALUES (?, ?, ?)").run(folders["/p/held"], new Date(now).toISOString(), new Date(now).toISOString());
    const asks = ["held", "free", "bare", "absent", null].flatMap((topic) => [{ topic }, { topic, source: "boot-resume" }, { topic, source: "agent-spawn" }]);
    const rust = await driver.call("turn.gate", { db: db.filename, now, asks, brake: { paused: [folders["/p/held"]], folders } });
    same(rust, asks.map(({ topic, source }: any) => {
      const answer = turnGateForTopic(db, source ? automation(source) : PERSON, topic, now);
      return { allowed: answer.allowed, reason: answer.reason, folder: projectFolderOfTopic(db, topic), project: projectIdOfTopic(db, topic) };
    }));
    // The handle is the process's: left open, the next test file would get this database.
    closeDatabase();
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
      await twice(seed, "turn.stray", { session: "s", text: "half tail", startedAt: c.startedAt, missing: c.missing, blocks: { r: blocks } }, (db) => {
        const log: unknown[] = [];
        // The same rule Bun computes; the port answers it from the arguments.
        const row = writeStrayAnswer({
          db,
          getMessageById: () => ({ id: "r", content: "half", blocks: structuredClone(blocks) }) as never,
          updateLastMessage: (k, updates, opts) => { log.push(["update", k, wire(updates), opts!.rowId]); return null; },
        }, { sessionKey: "s", text: c.missing ? `half${c.missing}` : "half", startedAt: c.startedAt });
        return { row, log };
      });
    }
  });
});

describe("headless turns", () => {
  async function bun(args: any) {
    const sent: string[] = [];
    const { takeTurnEnd, recordTurnEnd } = await import("../../../server/providers/turn-end-registry") as any;
    const turns = bootHeadlessTurns({
      topicsRouter: async (req: Request) => {
        sent.push(await req.text());
        if (args.deposit) recordTurnEnd(args.sessionKey, args.deposit);
        if (args.status === undefined) return new Response(null);
        const body = new ReadableStream({ start(c) { for (const chunk of args.chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); } });
        return new Response(body, { status: args.status });
      },
      activeStreams: new Map(), ctx: { loadLocalMessages: () => [] }, getMessageById: () => null, isChecksHold: () => false,
    } as never);
    takeTurnEnd(args.sessionKey);
    const end = args.leg === "turn"
      ? await turns.runHeadlessTurn(args.sessionKey, args.content, { timeoutMs: 0, contextMode: args.contextMode, dispatchedFor: args.dispatchedFor })
      : args.leg === "reattach"
        ? await turns.runHeadlessReattach(args.sessionKey, { timeoutMs: 0 }, args.provider, { dispatched: args.dispatched })
        : await turns.runHeadlessWoken(args.sessionKey, args.wokenSource);
    takeTurnEnd(args.sessionKey);
    return { end, sent };
  }
  test("the request of each leg and the end it reports", async () => {
    let n = 0;
    for (const leg of ["turn", "reattach", "woken"]) for (const status of [200, 409, 500, undefined]) {
      for (const extra of [{}, { contextMode: "lean", dispatchedFor: ["c1"], provider: "topics", dispatched: true, wokenSource: [{ source: "monitor", label: "l" }] }]) {
        const deposit = n % 2 ? { end: "cancelled", cause: "stall", detail: "d" } : undefined;
        const args = { leg, status, deposit, sessionKey: `headless-${++n}`, content: "do it", chunks: [": ping\n\n", "data: x\n\n", "data: [DONE]\n\n"], ...extra };
        const rust = await driver.call<any>("turn.headless", args);
        const theirs = await bun(args);
        same(rust.end, theirs.end);
        expect(rust.sent).toEqual(theirs.sent);
      }
    }
  }, 30_000);
});
