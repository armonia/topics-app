/**
 * @covers RUSTSRV-05
 * Group g6 against Bun: the Rust driver (`src/driver/g6.rs`) is held to what
 * Bun's modules answered on the same inputs, recorded in `g6.cases.json`. What
 * belongs to other cards was faked when recording as the driver fakes it. The
 * databases get the real schema from the Rust migrations (`native/server-db`).
 *
 *   bun test ./native/server-shared/parity/g6.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startDriver } from "./harness";
import { recordedCases } from "../../recorded";

const REPO = resolve(import.meta.dir, "../../..");
const root = mkdtempSync(join(tmpdir(), "parity-g6-"));
// The zone of `TZ` below, which the Rust side is handed by name.
const ZONE = "Asia/Kolkata";
Object.assign(process.env, { HOME: root, TOPICS_HOME: root, DATA_DIR: root, TZ: "Asia/Kolkata" });

const board = await import("../../../shared/board");
const shells = await import("../../../shared/background-shell-registry");

type Roster = { sessions?: any[]; sockets?: Record<string, number>; busy?: Record<string, boolean>; phases?: Record<string, unknown> };

let driver: ReturnType<typeof startDriver>;
const template = join(root, "template.db");
const recorded = recordedCases(import.meta.path, { root });
const keyOf = (value: unknown) => String(Bun.hash(JSON.stringify(value)));

beforeAll(() => {
  driver = startDriver();
  // The real schema, by the Rust migrations.
  const migrate = join(REPO, "native/server-db/target/release/driver_db");
  const made = spawnSync(migrate, [], { input: `${JSON.stringify({ op: "migrate", db: template, dir: null })}\n`, encoding: "utf8" });
  if (made.status !== 0) throw new Error(`no schema from ${migrate} (cargo build --release --manifest-path native/server-db/Cargo.toml --bin driver_db): ${made.error ?? made.stderr}`);
  const db = new Database(template);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
  db.close();
}, 600_000);

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function rust(fn: string, ...args: unknown[]): Promise<any> {
  const answer = await driver.call(fn, ...args);
  if ("error" in answer) throw new Error(answer.error);
  return answer.ok;
}

// ── pure functions ──────────────────────────────────────────────────────────
type Case = [string, ...unknown[]];
/** What Rust needs beyond Bun's arguments. */
function forRust([name, ...args]: Case): Case {
  if (name === "avvisoPerTurno") return [name, ...args, ZONE];
  if (name === "rateLimitNotice") return [name, ...args, ZONE];
  if (name === "waitOnPerson") {
    const [t, names, now] = args as [any, string[], number];
    const q = board.pendingQuestionComment(t.__comments ?? []);
    const given = {
      comment: q?.content ?? null,
      question: q ? (board.parseQuestionBlock(q.content)?.question ?? null) : null,
    };
    return [name, t, names, now, given];
  }
  return [name, ...args];
}

async function same(cases: Case[]) {
  const got = await rust("g6.pure", cases.map(forRust));
  const answers = recorded.take<any[]>(`pure ${keyOf(cases)}`);
  expect(answers.length).toBe(cases.length);
  cases.forEach((c, i) => {
    let have = got[i];
    // Two engines word a TypeError differently: only that both throw.
    if (answers[i].threw) have = "error" in have ? { threw: true } : have;
    expect({ case: c, ...have }).toEqual({ case: c, ...answers[i] });
  });
}

describe("pure functions", () => {
  test("abort cause and autonomy", async () => {
    const causes = ["user", "stall", "superseded", "wall-clock", "send-now", "other", "", null, 3, {}];
    const levels = [null, "ask", "auto-apply", "yolo", "nope", "", "plan", "acceptEdits", "bypassPermissions", "auto"];
    await same([
      ...causes.flatMap((c): Case[] => [["isMachineStop", c], ["isWantedStop", c], ["stopCauseOf", true, c], ["stopCauseOf", false, c], ["stopReachesSubagents", true, c], ["stopReachesSubagents", false, c]]),
      ...["stall", "superseded", "wall-clock"].map((c): Case => ["machineStopToolError", c]),
      ...levels.flatMap((l): Case[] => [["permissionModeForAutonomy", l], ["autonomyForPermissionMode", l], ["permissionModeAsks", l], ["planModeFor", false, l], ["planModeFor", true, l]]),
    ]);
    const got = await rust("g6.pure", [["internalAbortRequest", "topic:a\"é\tb", "stall"]]);
    expect(got[0].ok).toEqual(recorded.take("abort request"));
  });

  test("cancelled notices", async () => {
    const ends = ["cancelled", "error", "max_tokens", "refusal", "end_turn"];
    const causes = [undefined, "user", "session-reset", "turn-in-flight", "server-shutdown", "watchdog", "wall-clock", "stall", "superseded", "rate-limit", "api-unavailable", "broker-died", "tool-budget", "zzz"];
    const details = [undefined, "  ", " no thanks ", "resets at 2026-10-01T23:40:00Z", "it resets at 2026-10-01T05:05:00.000+02:00 ok", "resets at soon", "resets at 2026-13-01T00:00:00Z"];
    const cases: Case[] = [];
    for (const end of ends) for (const cause of causes) {
      const info = { end, cause };
      cases.push(["cancelledNotice", info], ["abortLogTitle", info]);
      for (const a of [true, false]) for (const b of [true, false]) cases.push(["avvisoPerTurno", info, a, b]);
    }
    for (const detail of details) cases.push(["rateLimitNotice", detail ?? null], ["avvisoPerTurno", { end: "refusal", detail }, true, false], ["avvisoPerTurno", { end: "error", cause: "rate-limit", detail }, false, false]);
    // Every notice Bun writes, read back by the recognisers.
    const texts = recorded.take<string[]>("notice texts");
    for (const t of texts) cases.push(["eCartelloDiInterruzione", t], ["isRestartNotice", t], ["noticePromisesResume", t]);
    cases.push(["eCartelloDiInterruzione", null], ["isRestartNotice", null]);
    const blocks = [null, [], [{ kind: "woken" }], [{ kind: "woken", source: "command" }], [null, { kind: "text" }, "x"]];
    for (const c of [...causes.filter(Boolean), null, 4]) {
      cases.push(["isResumableCause", c], ["isOutsideCause", c], ["isOutage", c]);
      for (const b of blocks) for (const d of [true, false]) cases.push(["outageCutNotResent", c, b, d], ["resumesByItself", c, b, d]);
    }
    await same(cases);
  });

  test("background notice rules", async () => {
    const levels = [null, "ask", "auto-apply", "yolo", "odd"];
    const cases: Case[] = [];
    for (const a of levels) for (const b of levels) {
      cases.push(["autonomyChangeOwed", a, b], ["owedChangesOf", { autonomy: a, model: "m" }, { autonomyLevel: b, model: null }, true]);
    }
    cases.push(["owedChangesOf", {}, {}, false], ["owedChangesOf", { autonomy: null }, {}, false], ["owedChangesOf", { model: null }, { model: "x" }, false]);
    for (const why of [undefined, null, "silent", "stuck-turn", "deadline", "superseded", "new"]) {
      cases.push(["backgroundNoticeText", { event: "closed", why, tasks: ["a", null, 3, "b"] }]);
      cases.push(["backgroundNoticeText", { event: "closed", cron: true, why, tasks: [] }]);
    }
    cases.push(["backgroundNoticeText", { event: "closed" }], ["backgroundNoticeText", { event: "deferred", change: "model" }], ["backgroundNoticeText", { event: "deferred" }]);
    for (const b of [null, [], [{ kind: "background-notice" }], [{ kind: "background-notice" }, { kind: "text" }], [null]]) cases.push(["isBackgroundNoticeRow", b]);
    await same(cases);
  });

  test("ask verdicts, identities, hold wire", async () => {
    const ids = [{}, { toolCallId: "a" }, { toolCallId: "" }, { toolCallId: "b" }, { questions: ["q"] }, { questions: [" q "] }, { questions: [] }, { toolCallId: "a", questions: ["q"] }];
    const cases: Case[] = [];
    for (const a of ids) for (const b of ids) cases.push(["bufferedAnswerFits", a, b]);
    for (const age of [null, 0, 90_000_000]) for (const alive of [null, true, false]) cases.push(["pendingAskVerdict", age, alive]);
    for (const p of ["codex", "topics", "claude-code", "claude-code-team", "jcode", "claude", "muse", ""]) cases.push(["providerHoldKey", p], ["providerHoldLabel", p]);
    for (const e of [null, "", "Claude: x", "Codex: y", "claude: z", "Other: a"]) cases.push(["isPlanWaitReason", e]);
    const texts = [null, "", "(resets_at: 2026-11-20T08:00:00Z)", "resets_at:2026-11-20T08:00:00.5Z tail", "resets_at: 2026-11-20T08:00:00+01:00", "resets_at: nope resets_at: 2026-11-20T08:00:00Z", "resets_at: 2026-13-20T08:00:00Z", "resets_at:\u00a02026-11-20T24:00:00Z", "resets_at: 2026-11-20T08:00:00.Z"];
    for (const t of texts) cases.push(["readDeclaredReset", t], ["holdFromDeclaredReset", t, 0], ["holdFromDeclaredReset", t, 1e14]);
    for (const s of ["2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T24:00:01Z", "2026-01-01T23:60:00Z", "2026-01-01", "2026-01", "2026", "2026-01-01T10:00Z", "2026-01-01T10Z", "2026-01-01T10:00:00.1234567Z", "2026-01-01T10:00:00+02:00", "2026-01-01T10:00:00+0200", "2026-01-01t10:00:00z", "2026-01-32T00:00:00Z", "2026-02-29", "+002026-01-01T00:00:00Z", "1969-12-31T23:59:59.999Z", "tomorrow", "", "2026-10-01T10:00:00Z."]) cases.push(["dateParse", s]);
    for (const u of [0, 86_400_000, 86_400_001]) cases.push(["holdAsksAPerson", u, 0]);
    await same(cases);
  });

  test("sub-agent transcripts", async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 9, 1, 10, 0, s)).toISOString();
    const j = JSON.stringify;
    const prompt = (s: number, text = "go") => j({ type: "user", timestamp: at(s), message: { content: text } });
    const said = (s: number, text: string, stop = "end_turn", extra = {}) => j({ type: "assistant", timestamp: at(s), message: { content: [{ type: "text", text }], stop_reason: stop, model: "claude-x" }, ...extra });
    const call = (s: number, id: string, name = "Bash", bg = true) => j({ type: "assistant", timestamp: at(s), message: { content: [{ type: "tool_use", id, name, input: { run_in_background: bg } }], stop_reason: "tool_use", model: "claude-x" } });
    const toolResult = (s: number, id: string, text: string, meta?: unknown) => j({ type: "user", timestamp: at(s), toolUseResult: meta, message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
    const notify = (s: number, id?: string) => j({ type: "user", timestamp: at(s), origin: { kind: "task-notification" }, message: { content: id ? `<tool-use-id>${id}</tool-use-id>` : "done" } });
    const queued = (s: number, id: string) => j({ type: "queue-operation", operation: "enqueue", timestamp: at(s), content: `<task-notification><tool-use-id>${id}</tool-use-id>` });
    const attached = (s: number, id: string) => j({ type: "attachment", timestamp: at(s), attachment: { type: "queued_command", commandMode: "task-notification", prompt: `<tool-use-id>${id}</tool-use-id>` } });
    const closed = (s: number) => j({ type: "system", subtype: "turn_duration", timestamp: at(s) });
    const transcripts: (string[] | null)[] = [
      null, [], ["", "not json", "[1]", "3", "null"],
      [prompt(0)], [prompt(0), said(5, "ok")], [prompt(0), said(5, "  "), said(6, "half", "tool_use")],
      [prompt(0), said(3, "boom", "end_turn", { isApiErrorMessage: true })],
      [prompt(0), call(1, "t1"), said(2, "later"), closed(3)],
      [prompt(0), call(1, "t1"), said(2, "later"), closed(3), notify(4, "t1"), said(5, "final")],
      [prompt(0), call(1, "t1"), call(1, "t2", "Monitor", false), notify(2), said(3, "a"), queued(4, "t2"), attached(5, "t2"), said(6, "b")],
      [prompt(0), call(1, "t3", "Bash", false), toolResult(2, "t3", "Command Running In Background"), said(3, "x")],
      [prompt(0), call(1, "t4", "Bash", false), toolResult(2, "t4", "fine", { backgroundTaskId: "b1" }), said(3, "x"), closed(3)],
      [prompt(0), toolResult(2, "t5", "removed to the backgrounds"), said(3, "x")],
      [prompt(0), said(1, "one"), prompt(10, "again"), said(11, "No response requested.", "end_turn", { message: { model: "<synthetic>", content: "n" } })],
      [j({ type: "user", isMeta: true, message: { content: "m" } }), j({ type: "user", isCompactSummary: 1, message: { content: "m" } }), j({ type: "user", message: { content: "[Request interrupted by user]" } }), j({ type: "user", message: { content: "\uFEFF " } }), prompt(1, "\u0085"), said(2, "ok")],
      [prompt(0, "go"), said(1, "pair \ud83d\ude00 and \\u d800 as text")],
      [j({ type: "user", message: { content: [{ type: "text", text: "a" }, { type: "text" }, { type: "image" }, { type: "text", text: "b" }] } }), said(1, "no time")],
    ];
    const endings = [undefined, "exited", "stopped", "closed", "swept", "lost", "reloaded", ""];
    const cases: Case[] = [];
    for (const lines of transcripts) {
      for (const line of lines ?? []) cases.push(["parseEvent", line], ["promptText", recorded.take(`event ${keyOf(line)}`)]);
      if (lines) cases.push(["promptCount", lines], ["childModel", lines], ["turnDurationMs", lines, 1], ["turnDurationMs", lines, 2], ["turnDurationMs", lines, 0]);
      for (const turn of [0, 1, 2, 3]) for (const ending of endings) cases.push(["classifyChildTurn", lines, turn, { ending }], ["classifyChildTurn", lines, turn, { ending, exitCode: 0 }], ["classifyChildTurn", lines, turn, { ending, exitCode: 2 }]);
      for (const ending of endings.slice(1, 7)) for (const turnsReported of [0, 1]) for (const undeliveredReported of [true, false]) cases.push(["endingChildTurn", lines, { turnsReported, undeliveredReported, ending, exitCode: 1 }]);
      const all = lines ?? [];
      for (const now of [Date.parse(at(10)), Date.parse(at(3)) + recorded.take<number>("stale background")]) {
        for (const forget of [0, 1, 5]) cases.push(["tally", [all.slice(0, 2), all.slice(2), []], { turnsReported: forget ? 1 : 0, seededAt: 0, now, undeliveredReported: false }, forget]);
        cases.push(["tally", [all], { turnsReported: 0, seededAt: null, now, undeliveredReported: false }, 0]);
        cases.push(["tally", [all], { turnsReported: 0, seededAt: now - 1000, now, undeliveredReported: false }, 0]);
      }
    }
    for (const c of [null, "s", 3, [], [{ type: "text", text: "z" }, null, "q"]]) cases.push(["contentText", c]);
    // A record with an unpaired surrogate is still a record (its text is only shown as U+FFFD by Rust).
    const lone = [prompt(0, "lone \ud800 surrogate"), said(1, "ok"), prompt(2, "\udc00 again"), said(3, "fine")];
    cases.push(["promptCount", lone], ["classifyChildTurn", lone, 1, {}], ["classifyChildTurn", lone, 2, {}], ["childModel", lone]);
    for (const status of ["completed", "undelivered"]) cases.push(["resultKey", "a", 2, status]);
    await same(cases);
  });

  test("tool names, resume verdict, repository keys, small shared rules", async () => {
    const cases: Case[] = [];
    for (const tools of [null, [], ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Grep", "Glob", "LS", "TodoWrite", "WebFetch", "Skill"], [" Agent ", "Task", "WebSearch", "", "mcp__topics__open_tab", "mcp__other__x"], ["constructor"], ["__proto__"], ["toString"]]) cases.push(["engineToolsOfProfile", tools]);
    for (const p of [null, { allowed: null, noDelegation: false }, { allowed: null, noDelegation: true }, { allowed: ["bash", "spawn_agent"], noDelegation: true }]) {
      for (const n of ["bash", "spawn_agent", "ask_user_question", "mcp__topics__ask_user_question", "read_file"]) cases.push(["toolAllowedByPolicy", p, n]);
    }
    const now = Date.parse("2026-10-03T00:00:00Z");
    for (const state of ["running", "stopped"]) for (const runtime of ["topics", "claude-code"]) for (const claudeSessionId of [null, "", "x"]) for (const endedAt of [null, "", "garbage", "2026-10-02T12:00:00.000Z", "2026-10-01T00:00:00.000Z"]) cases.push(["resumeVerdict", { state, runtime, claudeSessionId, endedAt }, now]);
    for (const r of [null, "", "  ", "git@GitHub.com:Org/Repo.git", "https://github.com/Org/Repo.GIT/", "ssh://git@host:22/a/b.git", "ssh://git@HOST/a%20b", "host:path", "host://x", "file:///tmp/x", "/local/path", "not a url", "http://[::1]:80/x", "user@host:/abs/path/", "a:b\nc", "https://host", "https://x.test/é.git", "git://Ex.ample.com//A//B//", "C:\\repo"]) cases.push(["normalizeRepositoryKey", r]);
    for (const id of ["", "ab", "abcdefghij", "abcdef😀x", "01234567-89ab"]) cases.push(["topicSessionKey", id]);
    cases.push(["shellProcessKey", "topic:a b/é😀", "sh:1 2"], ["backgroundShellBanner", "7"]);
    const banner = shells.backgroundShellBanner("7");
    for (const log of [banner, `${banner}\nout`, `${banner}x`, "out", ""]) cases.push(["stripBackgroundShellBanner", log, "7"]);
    for (const host of ["*", "0.0.0.0", "[::]", "::", "127.0.0.1", "[::1]", "localhost", "::ffff:127.0.0.1", "::FFFF:127.9", "fe80:1::1", "[FEA0::1]", "fec0::1", "192.168.1.2", "", "]["]) {
      const a = { host, port: 8777 };
      cases.push(["listenLabel", a], ["listenUrl", a], ["reachableFromNetwork", a]);
    }
    cases.push(["bindNotes", "with run_command"]);
    await same(cases);
  });

  test("agents at work", async () => {
    const row = (id: string, parentTopicId: string, state: string) => ({ kind: "agent", id, parentTopicId, state, name: id, runtime: "cli", preview: "", startedAt: "x" });
    const trees = [
      [], [row("a", "t", "working"), row("b", "t", "waiting")],
      [row("a", "t", "awaiting"), row("b", "a", "working"), row("c", "b", "working"), row("d", "t", "ended"), row("e", "d", "working")],
      [row("a", "t", "working"), row("b", "a", "working"), row("a", "b", "working"), row("t", "a", "working")],
      [row("x", "t", "awaiting"), row("y", "t", "awaiting"), row("shared", "x", "working"), row("shared", "y", "working")],
    ];
    await same(trees.flatMap((t): Case[] => [["agentsAtWorkBreakdown", t, "t"], ["agentsAtWorkBreakdown", t, "a"]]));
  });

  test("waits on a person", async () => {
    const names = ["Ada", "José", "a.b (c)"];
    const descriptions = [null, "", "aspetta: Ada", "ASPETTA:ada — ok or no?\nmore", "see «aspetta: Ada – which one?».", "aspetta: Adam yes", "aspetta: José please", "aspetta: Joséx please", "aspetta:\u00a0a.b (c)x - q", "aspetta: nobody", "aspetta: Ada: x\u2028y"];
    const cases: Case[] = descriptions.flatMap((d): Case[] => [["waitsLine", d, names], ["waitsLineAsk", d, names], ["waitsLine", d, []], ["waitsLine", d, ["  "]]]);
    for (const raw of [null, 3, "Ada, ada, José", '["x","X"," y "]', ["a", "A", "", 2, " b "]]) cases.push(["parseOwnerNames", raw]);
    const now = Date.parse("2026-10-01T12:00:00Z");
    const question = [{ author: "agent", content: "```question\nWhich?\n- a\n- b\n```" }];
    for (const status of ["done", "review", "backlog", "in_progress"]) {
      for (const extra of [{}, { __comments: question }, { awaitingAnswer: true }, { human_ask: " do it? " }, { human_ask: "pay?", human_ask_class: "spend" }, { description: "aspetta: Ada" }, { description: "aspetta: Ada go?" },
        { reviewIntervalMinutes: 30, reviewAt: "2026-10-01T11:30:00Z" }, { reviewIntervalMinutes: 30, reviewAt: "2026-10-01T09:00:00Z" }, { reviewIntervalMinutes: 30, reviewAt: "2026-10-01T09:00:00Z", lastPassAt: "2026-10-01T11:59:00Z" },
        { reviewIntervalMinutes: 30, reviewVerdictPerson: true }, { reviewIntervalMinutes: 30, human_ask: "why" }, { reviewIntervalMinutes: 30 }, { stage: "ci" }, { dispatch_state: "waited_out", dispatch_error: " nobody answered " }, { dispatch_state: "failed" }]) {
        cases.push(["waitOnPerson", { status, ...extra }, names, now]);
      }
    }
    await same(cases);
  });

  test("terminal roster frame", async () => {
    const roster: Roster = {
      sessions: [
        { id: "1", name: "a", createdAt: "x", cwd: "/w", command: "zsh", type: "shell" },
        { id: "2", name: "b", createdAt: 5, cwd: "/w", command: "claude", type: "claude-code", topicId: null, claudeSessionId: "", parentSessionKey: "topic:p" },
        { id: "3", name: "c", parentSessionKey: "topic:q", claudeSessionId: "s" },
      ],
      sockets: { "1": 2 }, busy: { "2": true }, phases: { "2": "working" },
    };
    await same([["terminalFrame", roster, true], ["terminalFrame", {}, false]]);
  });
});

// ── state with timers ───────────────────────────────────────────────────────
type Op = [string, ...any[]];
/** Inside one `advance`, Bun logs a promise's end after a synchronous callback: only the set is compared. */
const unordered = (steps: any[], ops: Op[]) => steps.map((s, i) => (ops[i]![0] === "advance" ? { ...s, events: s.events.map((e: unknown) => JSON.stringify(e)).sort() } : s));

async function sameAsk(ops: Op[]) {
  const got = await rust("g6.ask", ops);
  expect(unordered(got, ops)).toEqual(recorded.take(`ask ${keyOf(ops)}`));
}

describe("ask rendez-vous and human holds", () => {
  test("answer, buffer, legs, supersede, cancel (the cases of ask-user-bridge.test.ts)", async () => {
    await sameAsk([
      ["begin", "k", null, "Which?"], ["wait", "k", { timeoutMs: 5000 }, "l1"], ["state", "k"], ["deliver", "k", { Auth: "OAuth" }, {}], ["state", "k"],
      ["deliver", "j", { Q: "A" }, {}], ["wait", "j", { timeoutMs: 5000 }, "l2"],
      ["begin", "t"], ["wait", "t", { timeoutMs: 10 }, "l3"], ["advance", 10], ["state", "t"], ["advance", 30_000], ["begin", "t", 99], ["state", "t"], ["advance", 150_001], ["state", "t"],
      ["wait", "t", {}, "old"], ["wait", "t", {}, "new"], ["cancel", "t", "stopped"], ["state", "t"], ["cancel", "t"], ["end", "t"], ["end", "zz"],
      ["begin", "d", 5], ["state", "d"], ["wait", "d", {}, "default"], ["advance", 24_999], ["advance", 1], ["cancel", "d"],
    ]);
  });

  test("identity, unclaimed answers, forget", async () => {
    await sameAsk([
      ["deliver", "k", { a: "1" }, { toolCallId: "p1", questions: ["one"], tag: "first" }],
      ["wait", "k", { toolCallId: "p2" }, "other-panel"], ["wait", "k", { questions: ["two"] }, "other-question"], ["wait", "k", {}, "no-identity"],
      ["wait", "k", { questions: [" one "] }, "same-question"],
      ["deliver", "k", { a: "2" }, { toolCallId: "p1", tag: "second" }], ["deliver", "k", { a: "3" }, { toolCallId: "p1", tag: "same" }],
      ["deliver", "k", { a: "4" }, { toolCallId: "p9", tag: "displacing" }], ["forget", "k", { toolCallId: "p1" }], ["advance", 119_999], ["advance", 1],
      ["deliver", "k", { a: "5" }, { bufferTtlMs: 50, tag: "short" }], ["advance", 49], ["forget", "k", {}], ["advance", 10],
      ["deliver", "k", { a: "6" }, { bufferTtlMs: 5 }], ["advance", 6], ["wait", "k", {}, "gone"], ["cancel", "k"],
      ["begin", "i"], ["wait", "i", { toolCallId: "x", questions: ["q"] }, "n1"], ["state", "i"], ["wait", "i", { toolCallId: "", questions: [] }, "n2"], ["state", "i"],
      ["deliver", "i", { z: "z" }, {}], ["deliver", "i", { y: "y" }, { tag: "kept" }], ["cancel", "i"], ["advance", 200_000],
    ]);
  });

  test("a permission waits only inside its TTL", async () => {
    await sameAsk([
      ["permission", "p", 1000], ["state", "p"], ["begin", "p", 999_000], ["state", "p"], ["permission", "q", 7_200_000], ["state", "q"],
      ["wait", "p", {}, "leg"], ["release", "p", "turn over"], ["state", "p"],
    ]);
  });
});

async function sameHolds(ops: Op[], base = "https://api.anthropic.com") {
  const path = join(root, `rust-${Math.random().toString(36).slice(2)}`, "hold.json");
  const got = await rust("g6.holds", { path, baseUrl: base, zone: ZONE, ops });
  expect(got).toEqual(recorded.take(`holds ${base} ${keyOf(ops)}`));
}

describe("provider holds", () => {
  const T = Date.parse("2026-09-04T13:00:00Z");
  const H = 3_600_000;
  const hold = (untilMs: number, window = "five_hour", provider?: string) => ({ untilMs, window, reason: `r ${window}`, ...(provider ? { provider } : {}) });

  test("set, extend, expire, mirror, restore", async () => {
    await sameHolds([
      ["get", T], ["set", hold(T + H), T], ["file"], ["set", hold(T + H / 2), T + 1], ["set", hold(T + 2 * H, "seven_day"), T + 2], ["set", hold(T + H, "usage_limit", "codex"), T], ["file"],
      ["get", T + 3, "codex"], ["held", "codex", T], ["held", "claude-code", T], ["held", "muse", T], ["held", "claude", T],
      ["billing", "muse", T], ["billing", "claude", T], ["held", "muse", T], ["clearRuntime", "codex"], ["clearRuntime", "muse"], ["held", "muse", T], ["clear", "nothing"], ["clear", "codex"], ["clear", null], ["clear", null], ["file"],
      ["set", hold(T + H), T], ["get", T + H], ["get", T + H - 1],
    ]);
  });

  test("the mirror read back, damaged files included", async () => {
    const one = JSON.stringify({ untilMs: T + H, window: "five_hour", reason: "legacy" });
    const contents = [
      one, JSON.stringify({ codex: { untilMs: T + H, window: "usage_limit", reason: "c", sinceMs: 5 }, claude: { untilMs: T + 2 * H, window: "seven_day", reason: "s" } }),
      JSON.stringify({ codex: { untilMs: T + H, window: "api-down", reason: "c" }, other: { untilMs: T - 1, window: "five_hour", reason: "old" } }),
      JSON.stringify({ claude: { untilMs: T - 1, window: "five_hour", reason: "old" } }), JSON.stringify({ claude: { untilMs: T + H, window: "nope", reason: "x" } }),
      "{", "null", "5", '"abc"', "[]", "{}", `[${one},${one}]`,
    ];
    for (const text of contents) {
      // The folder exists before the write, as on a restart.
      await sameHolds([["set", hold(T + 1), T], ["configure", T], ["clear", null], ["set", hold(T + 1), T - 10], ["write", text], ["configure", T], ["file"], ["get", T], ["get", T, "codex"], ["get", T, "0"], ["clear", null], ["clear", "codex"], ["clear", "0"], ["clear", "1"]]);
    }
  });

  test("API outage: the horizon doubles and an answer lifts it", async () => {
    const ops: Op[] = [["apiDown", T]];
    let at = T;
    for (let i = 0; i < 6; i++) ops.push(["apiDown", at += 2 * H], ["get", at]);
    ops.push(["lastAnswer"], ["liftApiDown", at + 1], ["lastAnswer"], ["get", at + 1], ["apiDown", at + 2], ["clear", null],
      ["set", hold(at + 9 * H), at], ["apiDown", at + 3], ["liftApiDown", at + 4], ["get", at + 4], ["brakes", at + 4], ["clear", null], ["apiDown", at], ["brakes", at]);
    await sameHolds(ops);
  });

  test("plan usage, early stop, brakes (margin window and brakes tests)", async () => {
    const five = (u: number, resetsAtMs: number | null = T + 2 * H) => ({ fiveHour: { utilization: u, resetsAtMs }, sevenDay: { utilization: 10, resetsAtMs: T + 50 * H } });
    for (const base of ["https://api.anthropic.com", "http://127.0.0.1:8080", "http://localhost:1/x", "http://[::1]:9", "nonsense", "http://127.1"]) {
      await sameHolds([
        ["usage", T], ["record", five(50), T], ["usage", T], ["earlyStop", T], ["brakes", T], ["lift", T],
        ["record", five(75), T + 1], ["earlyStop", T + 1], ["earlyStop", T + 1, 70], ["brakes", T + 1],
        ["record", five(95.5), T + 2], ["brakes", T + 2], ["lift", T + 2], ["brakes", T + 2], ["earlyStop", T + 2], ["record", five(99, T + 2 * H + 60_000), T + 3], ["brakes", T + 3], ["brakes", T + 2 * H + 1],
        ["record", five(92, null), T + 4], ["earlyStop", T + 4], ["record", { fiveHour: null, sevenDay: null }, T + 5], ["usage", T + 5],
        ["quota", { utilization: 91, resetsAtMs: T + 3 * H, observedAtMs: T - 10 }], ["usage", T + 6], ["brakes", T + 6], ["record", five(5), T + 7], ["usage", T + 8],
        ["quota", { utilization: 91, resetsAtMs: T + 3 * H, observedAtMs: T + 100 }], ["usage", T + 200_000],
        ["set", hold(T + H, "five_hour"), T], ["brakes", T + 9], ["lift", T + 9], ["clear", null], ["set", hold(T + H, "seven_day", "claude-board"), T], ["brakes", T + 9], ["set", hold(T + H, "usage_limit", "codex"), T], ["brakes", T + 9],
        ["clearUsage"], ["clearUsage"], ["clear", "codex"], ["clear", "claude-board"],
      ], base);
    }
  });

  test("labels in the device's zone", async () => {
    await sameHolds([["label", T + H, T], ["label", T + 12 * H, T], ["label", T + 6 * 24 * H, T], ["label", T - 40 * 24 * H, T], ["label", 1e20, T]]);
  });
});

test("background notices wait for the turn to close", async () => {
  const closed = (t: string) => ({ kind: "background-notice", event: "closed", tasks: [t] });
  const ops: Op[] = [
    ["post", "a", closed("x")], ["streaming", ["a", "b"]], ["post", "a", closed("y")], ["post", "a", closed("z")], ["advance", 1200], ["streaming", ["b"]], ["advance", 500],
    ["streaming", ["b"]], ["post", "b", closed("gone")], ["post", "b", { kind: "background-notice", event: "deferred", change: "model" }], ["take", "b"], ["take", "b"], ["advance", 2000], ["streaming", []], ["advance", 500],
    ["streaming", ["c"]], ["post", "c", closed("capped")], ["advance", 29 * 60_000], ["advance", 61_000],
    ["streaming", []], ["post", "d", { event: "closed" }],
    ["refresh", "e", { effort: true, autonomy: true, model: false }, "deferred-background"], ["refresh", "e", { autonomy: true }, "applied"], ["refresh", "e", { model: true }, "throw"], ["refresh", "e", {}, "deferred-background"],
  ];
  expect(await rust("g6.notices", ops)).toEqual(recorded.take("notices"));
});

test("swap freeze hold", async () => {
  const view = { id: "t1", sessionKey: "k", n: 1 };
  const ops: Op[] = [
    ["count"], ["isHold", "k"], ["ms", "k", 0], ["release", "k"], ["views"], ["announce"],
    ["set", { views: [view], count: 2, hold: true, ms: 50, release: 1 }], ["count"], ["isHold", "k"], ["ms", "k", 0], ["release", "k"], ["views"],
    ["broadcast"], ["announce"], ["inject", [{ id: "fake" }]], ["views"], ["set", {}], ["count"], ["isHold", "k"], ["ms", "k", 0], ["release", "k"], ["views"], ["set", null], ["inject", []],
  ];
  expect(await rust("g6.freeze", ops)).toEqual(recorded.take("freeze"));
});

// ── the database ────────────────────────────────────────────────────────────
let dbSeq = 0;
async function sameDb(ops: Op[]) {
  const path = join(root, `rust-${++dbSeq}.db`);
  copyFileSync(template, path);
  const kept = recorded.take<any[]>(`db ${keyOf(ops)}`);
  const got = (await rust("g6.db", path, ops)).map((s: any) => ("error" in s.value ? { ...s, value: { threw: true } } : s));
  got.forEach((step: unknown, i: number) => expect({ op: ops[i], step }).toEqual({ op: ops[i], step: kept[i] }));
  expect(got.length).toBe(kept.length);
}

const q = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const insert = (table: string, row: Record<string, unknown>): Op => ["sql", `INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.values(row).map(q).join(",")})`];
const AT = "1970-01-01T00:00:01.000Z";
const when = (h: number) => new Date(Date.UTC(2026, 9, 1, h)).toISOString();

describe("sub-agent store and policy", () => {
  const child = (id: string, over: Record<string, unknown> = {}): Op => ["insertSubagent", {
    id, parentSessionKey: "topic:p", name: id, model: "sonnet", agentType: "scout", effort: "low", promptSnippet: "find it",
    cwd: "/p", branch: null, claudeSessionId: `session-${id}`, createdAt: when(10), ...over,
  }, AT];
  const res = (turn: number, status = "completed") => ({ agentId: "c1", name: "c1", turn, status, partial: false, text: "done", model: null, agentType: "scout", durationMs: 1000.5, cwd: "/p", branch: null });
  const dump: Op[] = [["select", "SELECT * FROM subagents ORDER BY id"], ["select", "SELECT * FROM system_chats ORDER BY topic_id"], ["select", "SELECT * FROM subagent_reported_turns ORDER BY subagent_id, turn_id"], ["select", "SELECT * FROM subagent_started_turns ORDER BY subagent_id, turn_id"]];

  test("rows, states, turns, pending results, adoption", async () => {
    await sameDb([
      child("c1"), child("c2", { parentSessionKey: "topic:q", branch: "b2" }), child("c3", { runtime: "topics", sessionKey: "topic:c3", tools: ["read_file", "bash"], runtimeReason: "fallback" }),
      child("g1", { parentSessionKey: "topic:c3", runtime: "topics", sessionKey: "topic:g1", tools: [], branch: "" }), child("c4", { runtimeReason: "odd" }),
      ["getSubagent", "c1"], ["getSubagent", "nope"], ["getSubagentBySessionKey", "topic:c3"], ["subagentRuntimeReason", "c3"], ["subagentRuntimeReason", "c4"], ["subagentRuntimeReason", "c1"],
      ["runningSubagents", "topic:p"], ["runningSubagents", null], ["runningSubagents", ""], ["countRunningLocalChildren"], ["countLocalChildrenBornSince", "topic:p", when(9)], ["countLocalChildrenBornSince", "topic:p", when(11)],
      ["markSubagentRemote", "c2", { machineId: "m1", runId: "r1" }], ["countRunningRemoteChildren", "m1"], ["countRunningLocalChildren"],
      ["subagentDepth", "topic:p"], ["subagentDepth", "topic:c3"], ["subagentDepth", "topic:g1"], ["subagentDepth", "c1"], ["rootSessionKeyOf", "topic:g1"], ["rootSessionKeyOf", "x"],
      ["setSubagentState", "c1", "stopped", when(11)], ["setSubagentState", "nope", "lost", when(11)], ["endedSubagents", "topic:p", Date.parse(when(12))], ["endedSubagents", "topic:p", Date.parse(when(48))], ["endedNativeChildren"],
      ["setSubagentState", "c3", "retired", when(12)], ["endedNativeChildren"], ["setSubagentState", "c1", "running", when(13)], ["setSubagentSessionId", "c1", "s2"],
      ["moveSubagentToEngine", "c1", { sessionKey: "topic:c1", tools: null, model: null }], ["moveSubagentToEngine", "c4", { sessionKey: "topic:c4", tools: ["glob"], model: "opus" }],
      ["markTurnReported", "c1", 3, when(11)], ["markTurnReported", "c1", 2, when(12)],
      ["claimTurnReport", "c1", "t1", "completed", when(11)], ["claimTurnReport", "c1", "t1", "failed", when(12)], ["turnWasReported", "c1", "t1"], ["turnWasReported", "c1", "t2"],
      ["recordTurnStarted", "c1", "t1", when(9)], ["lastUnreportedTurn", "c1"], ["recordTurnStarted", "c1", "t2", when(10)], ["recordTurnStarted", "c1", "t2", when(15)], ["lastUnreportedTurn", "c1"], ["lastUnreportedTurn", "c2"],
      ["claimTurnReport", "c1", "t2", "lost", when(13)], ["lastReportedTurnStatus", "c1"], ["lastReportedTurnStatus", "c2"], ["subagentBranchesOf", "topic:q"], ["subagentBranchesOf", "topic:c3"],
      ["markSubagentEngaged", "c1", when(1)], ["markSubagentEngaged", "c1", when(2)], ["isSubagentEngaged", "c1"], ["isSubagentEngaged", "c2"],
      ["addPendingResult", "c1", res(1)], ["addPendingResult", "c1", res(2, "failed")], ["addPendingResult", "c1", res(1)], ["pendingResultsOf", "c1"], ["parentHasPendingResults", "topic:p"],
      ["markPendingResultRowWritten", "c1", 1, "completed"], ["markPendingResultRowWritten", "c1", 9, "completed"], ["allPendingResults"],
      ["setSubagentState", "c1", "lost", when(14)], ["parentHasPendingResults", "topic:p"], ["clearPendingResult", "c1", 2, "failed"], ["clearPendingResult", "c1", 1, "completed"], ["pendingResultsOf", "c1"],
      ["sql", "UPDATE subagents SET pending_results = '[null]' WHERE id = 'c2'"], ["addPendingResult", "c2", res(1)], ["clearPendingResult", "c2", 1, "completed"], ["markPendingResultRowWritten", "c2", 1, "completed"],
      ["sql", "UPDATE subagents SET pending_results = '{bad', tools = '{bad' WHERE id = 'c3'"], ["pendingResultsOf", "c3"], ["allPendingResults"], ["getSubagent", "c3"],
      ["adoptChat", { id: "c1", sessionKey: "topic:x", parentSessionKey: "topic:p", name: "taken", cwd: "/p", adoptedBy: "person" }, when(15)],
      ["claimTurnReport", "a1", "t", "completed", when(1)], ["adoptChat", { id: "a1", sessionKey: "topic:a1", parentSessionKey: "topic:p", name: "adopted", cwd: "/w", adoptedBy: "agent" }, when(16)],
      ["isAdoptedSubagent", "a1"], ["isAdoptedSubagent", "c1"], ["subagentDepth", "topic:a1"], ["rootSessionKeyOf", "topic:a1"],
      ["reparentSubagent", "a1", "topic:q"], ["reparentSubagent", "nope", "topic:q"], ["releaseSubagentRow", "c2"], ["releaseSubagentRow", "nope"], ...dump,
    ]);
  });

  test("a database without the tables", async () => {
    await sameDb([
      ["sql", "DROP TABLE subagents; DROP TABLE subagent_reported_turns; DROP TABLE system_chats; DROP TABLE subagent_started_turns"],
      child("c1"), ["getSubagent", "c1"], ["runningSubagents", null], ["claimTurnReport", "c1", "t", "completed", AT], ["lastUnreportedTurn", "c1"],
      ["addPendingResult", "c1", res(1)], ["setSubagentState", "c1", "lost", AT], ["adoptChat", { id: "a", sessionKey: "k", parentSessionKey: "p", name: "n", cwd: "/", adoptedBy: "x" }, AT],
      ["stoppedSubagentChat", "c1"], ["isSystemChat", "c1"], ["nativeSubagentToolPolicy", "topic:c1"], ["isSpawnedChildSession", "topic:c1"],
    ]);
  });

  test("tool policy of a chat", async () => {
    await sameDb([
      insert("chat_tool_limits", { session_key: "topic:lim", tools: '["bash","bash",3,"grep"]', created_at: AT }),
      insert("chat_tool_limits", { session_key: "topic:bad", tools: "{", created_at: AT }),
      child("c1", { runtime: "topics", sessionKey: "topic:c1", tools: ["bash"] }),
      child("g1", { parentSessionKey: "topic:c1", runtime: "topics", sessionKey: "topic:g1" }),
      child("cli", { parentSessionKey: "topic:p" }),
      ["adoptChat", { id: "a1", sessionKey: "topic:lim2", parentSessionKey: "topic:p", name: "n", cwd: "/", adoptedBy: "x" }, AT],
      ...["topic:lim", "topic:bad", "topic:c1", "topic:g1", "topic:none", "topic:lim2", "cli"].flatMap((k): Op[] => [["nativeSubagentToolPolicy", k], ["spawnedChildOf", k], ["isSpawnedChildSession", k]]),
      ["spawnedChildOf", "a1"],
      ["sql", "DROP TABLE chat_tool_limits"], ["nativeSubagentToolPolicy", "topic:c1"],
    ]);
  });
});

describe("wake adoption", () => {
  test("verdicts and the launch a wake answers", async () => {
    const task = (id: string, over: Record<string, unknown>) => insert("tasks", { id, project_id: "p", text: id, created_at: when(10), updated_at: when(10), ...over });
    const retired = (ref: string, reason: string, at: string) => insert("retirements", { kind: "topic", ref_id: ref, reason, retired_at: at });
    const ops: Op[] = [
      task("run", { status: "in_progress", assigned_topic_id: "T1" }), task("fan", { status: "in_progress" }), task("launched", { status: "done", created_by_topic_id: "A" }),
      insert("task_attempts", { id: "a2", task_id: "fan", idx: 2, state: "running", topic_id: "T2", created_at: when(10) }),
      insert("subagents", { id: "s1", parent_session_key: "topic:a", name: "s", cwd: "/", created_at: when(10), state: "stopped", runtime: "topics" }),
      retired("A", "archive", when(9)), retired("B", "task-release", when(9)), retired("C", "tab-close", when(11)), retired("s1", "bulk-archive", when(9)),
      ...["T1", "T2", "T3", "s1"].flatMap((id): Op[] => [["runningTaskOwnsTopic", id], ["stoppedSubagentChat", id]]),
      ["markSystemChat", "sys", "task"], ["markSystemChat", "sys", "attempt"], retired("sys", "archive", when(1)), ["isSystemChat", "sys"], ["isSystemChat", "A"], ["select", "SELECT * FROM system_chats"],
    ];
    const launches = [null, { startedAt: when(10) }, { startedAt: "" }, { startedAt: when(8) }, { startedAt: when(9) }, { subagentId: "s1" }, { taskId: "launched" }, { taskId: "nope" }];
    for (const id of ["A", "B", "C", "sys"]) for (const l of launches) ops.push(["launchedSinceRetired", id, "topic:a", l]);
    for (const topic of [null, { id: "x" }, { id: "x", archived: true }, { id: "x", archived: false }]) {
      for (const flags of [{}, { stopped: true }, { owned: true }, { since: true }, { since: false }]) ops.push(["wakeVerdict", topic, flags]);
    }
    for (const topic of [null, { id: "A", archived: true }, { id: "A", archived: true, provider: "codex" }, { id: "T1", archived: true }, { id: "s1" }, { id: "T9", provider: "" }]) {
      for (const [held, def] of [["claude-code", null], ["codex", "codex"], [null, null], ["codex", null]]) {
        ops.push(["launchingChatCanWake", { topic, held, default: def }, "topic:a", { subagentId: "s1" }], ["launchingChatCanWake", { topic, held, default: def }, "topic:a", null]);
      }
    }
    ops.push(["sql", "DROP TABLE retirements; DROP TABLE task_attempts"], ["launchedSinceRetired", "A", "topic:a", { startedAt: when(10) }], ["runningTaskOwnsTopic", "T2"], ["sql", "DROP TABLE tasks"], ["runningTaskOwnsTopic", "T1"]);
    await sameDb(ops);
  });
});

describe("background rows", () => {
  test("rows are read back in pages, newest first", async () => {
    const ops: Op[] = [];
    for (let i = 1; i <= 45; i++) {
      const blocks = i % 4 === 0 ? '[{"kind":"background-notice"}]' : i % 4 === 1 ? "{bad" : i % 4 === 2 ? null : "null";
      ops.push(insert("messages", { id: `m${i}`, session_key: i % 9 === 0 ? "other" : "k", role: "assistant", content: i % 5 ? `c${i}` : null, blocks, timestamp: when(1) }));
    }
    ops.push(["rowsBack", "k", null], ["rowsBack", "k", 7], ["rowsBack", "none", null], ["rowsBack", "other", null]);
    await sameDb(ops);
  });
});

describe("delegated agent start", () => {
  const stamp = { created_at: 1, updated_at: 1 };
  const seed: Op[] = [
    insert("people", { id: "ada", display_name: "Ada", ...stamp }), insert("devices", { id: "d1", name: "d", token_hash: "h", created_at: 1, person_id: "ada" }),
    insert("devices", { id: "d2", name: "d", token_hash: "h2", created_at: 1, person_id: null }),
    insert("orgs", { id: "o1", name: "o", ...stamp }), insert("org_members", { org_id: "o1", person_id: "ada", joined_at: 1, updated_at: 1 }),
    insert("machines", { id: "local", name: "Here", hostname: "h", arch: "a", platform: "p", daemon_version: "1", last_heartbeat_at: 1, last_seen_at: 1, ...stamp }),
    insert("machines", { id: "far", name: "There", hostname: "f", arch: "a", platform: "p", daemon_version: "1", last_heartbeat_at: 1, last_seen_at: 1, base_url: "http://node", ...stamp }),
    insert("projects", { id: "store", name: "n", slug: "s", path: "/w/p", created_at: 1, updated_at: 1 }),
    insert("tasks", { id: "t1", project_id: "board:/w/p", text: "t", status: "backlog", created_at: AT, updated_at: AT }),
    insert("tasks", { id: "t2", project_id: "elsewhere", text: "t", status: "backlog", created_at: AT, updated_at: AT }),
    insert("tasks", { id: "t3", project_id: "store", text: "t", status: "todo", created_at: AT, updated_at: AT }),
  ];
  const grant = (over: Record<string, unknown> = {}): Op => ["putAgentStartCapability", {
    subjectType: "person", subjectId: "ada", projectId: "store", machineId: "far", repositoryKey: "host/repo", model: "sonnet", effort: "low", maxDurationMinutes: 30, grantedByPersonId: "owner", now: 1000, ...over,
  }];
  const cap = { id: "cap-3", subjectType: "org", subjectId: "o1", projectId: "store", machineId: "far", machineName: "There", repositoryKey: "host/repo", model: "sonnet", effort: "low", maxDurationMinutes: 30, maxAttempts: 1, fanout: 1, grantedByPersonId: "owner", grantedAt: 3000, expiresAt: null, revokedAt: null };
  const live = (over: Record<string, unknown> = {}): Op => ["liveAgentStartCapability", { principals: [{ kind: "device", id: "d1" }, { kind: "person", id: "ada" }, { kind: "org", id: "o1" }, { kind: "person", id: "" }], projectId: "board:/w/p", now: 5000, ...over }];
  const dump: Op[] = [["select", "SELECT * FROM agent_start_capabilities ORDER BY id"], ["select", "SELECT * FROM delegated_run_audit ORDER BY id"], ["select", "SELECT id, status, machine_id, model, model_effort, delegated_start_capability_id, run_initiator_person_id, run_initiator_device_id, updated_at FROM tasks ORDER BY id"]];

  test("grant, revoke, queue, policy, audit", async () => {
    const queue = (taskId: string, capability: unknown = cap): Op => ["queueDelegatedRun", { taskId, capability, initiatorPersonId: "ada", initiatorDeviceId: "d1", now: 6000 }];
    await sameDb([
      ...seed, grant(), grant({ now: 2000, expiresAt: 4000 }), live(), live({ now: 3000 }), grant({ subjectType: "org", subjectId: "o1", now: 3000 }),
      live(), live({ principals: [] }), live({ principals: [{ kind: "person", id: "" }] }), live({ canonicalLocalMachineId: "local" }),
      insert("machine_repository_authorizations", { id: "a1", machine_id: "far", repository_key: "host/repo", authorized_by_person_id: "o", authorized_at: 1 }),
      live(), live({ projectId: "store" }), live({ projectId: "nothing" }),
      ["listAgentStartCapabilities", "store"], ["listAgentStartCapabilities", "nothing"],
      queue("t2"), queue("t3"), queue("missing"), ["delegatedPolicyForTask", "t1", 7000, null], queue("t1"), queue("t1"),
      ["delegatedPolicyForTask", "t1", 7000, null], ["delegatedPolicyForTask", "t1", 7000, "local"], ["delegatedPolicyForTask", "t1", 7000, "far"], ["delegatedPolicyForTask", "nope", 7000, null],
      ["appendDelegatedRunAudit", { taskId: "t1", phase: "dispatch", executionSessionId: "s", now: 8000 }, {}], ["appendDelegatedRunAudit", { taskId: "t1", phase: "resume", now: 9000 }, {}],
      ["appendDelegatedRunAudit", { taskId: "t1", phase: "completed", outcome: "ok", now: 9500 }, {}], ["appendDelegatedRunAudit", { taskId: "t1", phase: "resume", now: 9600 }, {}],
      ["appendDelegatedRunAudit", { taskId: "t3", phase: "dispatch", now: 9000 }, {}], ["appendDelegatedRunAudit", { taskId: "t3", phase: "failed", now: 9000 }, {}],
      ["delegatedPolicyForTask", "t1", 10_000_000, null],
      ["revokeAgentStartCapability", { capabilityId: "cap-3", projectId: "store", revokedByPersonId: "owner", now: 9700 }], ["revokeAgentStartCapability", { capabilityId: "cap-3", projectId: "store", revokedByPersonId: "owner", now: 9800 }],
      ["delegatedPolicyForTask", "t1", 9900, null], ["appendDelegatedRunAudit", { taskId: "t1", phase: "dispatch", now: 9900 }, {}], ...dump,
    ]);
  });

  test("authority stops with its member, device or person", async () => {
    const org = { ...cap, id: "cap-1", grantedAt: 1000, machineId: "local", machineName: "Here" };
    const check: Op[] = [["delegatedPolicyForTask", "t1", 7000, null], ["delegatedPolicyForTask", "t1", 7000, "local"], ["delegatedPolicyForTask", "t1", 7000, "other-mac"], live(), live({ canonicalLocalMachineId: "other-mac" })];
    await sameDb([
      ...seed, grant({ subjectType: "org", subjectId: "o1", machineId: "local" }),
      ["queueDelegatedRun", { taskId: "t1", capability: org, initiatorPersonId: "ada", initiatorDeviceId: "d1", now: 6000 }], ...check,
      ["sql", "UPDATE org_members SET local_blocked_at = 1"], ...check, ["sql", "UPDATE org_members SET local_blocked_at = NULL; UPDATE orgs SET revoked_at = 1"], ...check,
      ["sql", "UPDATE orgs SET revoked_at = NULL; UPDATE devices SET revoked_at = 1 WHERE id = 'd1'"], ...check,
      ["sql", "UPDATE devices SET revoked_at = NULL; UPDATE people SET revoked_at = 1"], ...check,
      ["sql", "UPDATE people SET revoked_at = NULL; UPDATE devices SET person_id = NULL WHERE id = 'd1'"], ...check,
      ["sql", "UPDATE devices SET person_id = 'ada' WHERE id = 'd1'; UPDATE agent_start_capabilities SET recipient_kind = 'device', recipient_id = 'd1'"], ...check,
    ]);
  });

  test("the envelope of the computer that runs it", async () => {
    const envelope = { capability_id: "c", subject_device_id: "d9", machine_id: "local", repository_key: "k", model: "m", effort: "e", max_duration_minutes: 5 };
    await sameDb([
      ...seed,
      insert("delegated_node_authorizations", { id: "a", credential_hash: "h", authorized_by_person_id: "o", authorized_at: 1, ...envelope, max_attempts: 1, fanout: 1 }),
      insert("delegated_node_runs", { run_id: "t1", origin_task_id: "o1", project_id: "board:/w/p", authorization_id: "a", ...envelope, max_attempts: 1, fanout: 1, deadline_at: 5000, created_at: 1 }),
      ["delegatedPolicyForTask", "t1", 1000, null], ["delegatedPolicyForTask", "t1", 1000, "local"], ["delegatedPolicyForTask", "t1", 1000, "far"], ["delegatedPolicyForTask", "t1", 6000, null],
      ["appendDelegatedRunAudit", { taskId: "t1", phase: "dispatch", now: 1000 }, {}], ["appendDelegatedRunAudit", { taskId: "t1", phase: "dispatch", now: 6000 }, {}],
      ["sql", "UPDATE delegated_node_runs SET subject_person_id = 'ada'; UPDATE delegated_node_authorizations SET subject_person_id = 'ada'"], ["delegatedPolicyForTask", "t1", 1000, null],
    ]);
  });
});

describe("agent census", () => {
  test("counting, ownership, orphans, spawn gate (the cases of agent-census.test.ts)", async () => {
    const id = (n: number) => `${String(n).repeat(8)}-0000-4000-a000-000000000000`;
    const key = (n: number): string => recorded.take(`topic key ${n}`);
    const topic = (n: number, archived = 0) => insert("topics", { id: id(n), name: "n", slug: `s${n}`, session_key: key(n), created_at: AT, updated_at: AT, archived });
    const task = (t: string, over: Record<string, unknown>) => insert("tasks", { id: t, project_id: "p1", text: t, created_at: AT, updated_at: AT, status: "in_progress", ...over });
    const term = (s: string, parent: string | null, status = "active") => insert("terminal_sessions", { id: s, name: s, cwd: "/", created_at: AT, parent_session_key: parent, status });
    const spawn = (parentSessionKey: string, cap: unknown, resources?: unknown): Op => ["boardSpawnRefusal", { parentSessionKey, cap, ...(resources === undefined ? {} : { resources }) }];
    await sameDb([
      topic(1), topic(2), topic(3), topic(4, 1), topic(5),
      insert("machines", { id: "far", name: "f", hostname: "f", arch: "a", platform: "p", daemon_version: "1", last_heartbeat_at: 1, last_seen_at: 1, base_url: "http://node", created_at: 1, updated_at: 1 }),
      task("a", { assigned_topic_id: id(1), dispatch_state: "working" }), task("b", { assigned_topic_id: id(2), dispatch_state: "needs_input", project_id: "p2" }),
      task("c", { assigned_topic_id: id(3), status: "review", dispatch_state: "working" }), task("d", { dispatch_state: "starting", machine_id: "far" }), task("e", { dispatch_state: "starting", archived: 1 }),
      term("k1", key(1)), term("k2", key(2)), term("k3", key(3)), term("k4", key(4)), term("k5", key(5)), term("k9", key(9)), term("full", `topic:${id(1)}`), term("off", key(1), "dormant"), term("solo", null), term("odd", "other:1"),
      ...[null, "p1", "p2", ""].flatMap((p): Op[] => [["dispatchedTaskCount", p], ["boardChildCount", p], ["liveAgentCount", p]]),
      ...[key(1), `topic:${id(2)}`, key(3), key(5), "k1", "k5", "solo", "odd", "unknown"].map((k): Op => ["boardTaskForSession", k]),
      ["orphanBoardChildSessions"], ["orphanChatChildSessions"], ["orphanChildSessions"],
      spawn(key(5), 1), spawn("k1", 9), spawn(key(1), 1), spawn(key(1), 100), spawn(key(1), 0), spawn(key(1), 2.9), spawn(key(1), null), spawn(key(1), 1, { admission: null }), spawn(key(1), 1, { admission: { admit: true, blockedBy: null } }), spawn(key(1), 1, { admission: { admit: false, blockedBy: "memory" } }), spawn(key(1), 1, { admission: { admit: false, blockedBy: null } }),
    ]);
  });
});
