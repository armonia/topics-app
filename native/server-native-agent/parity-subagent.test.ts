/**
 * The Rust sub-agent code against Bun's (`server/lib/native-subagents.ts`,
 * `subagent-runtime.ts`, `native-subagent-spend.ts`): the same scenario, step by
 * step, on two databases with the same schema, then every answer, every notice
 * to the parent and every row compared.
 *
 *   cargo build --release --manifest-path native/server-native-agent/Cargo.toml --bin driver_subagent
 *   bun test ./native/server-native-agent/parity-subagent.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import * as native from "../../server/lib/native-subagents";
import * as runtime from "../../server/lib/subagent-runtime";
import * as spend from "../../server/lib/native-subagent-spend";
import * as store from "../../server/lib/subagent-store";
import { claudeTranscriptPath } from "../../scripts/lib/usage/claude-transcript-path";
import { recordTurnEnd, recordTurnStart, resetTurnEndRegistry } from "../../server/providers/turn-end-registry";
import { newestClaudeId } from "../../server/providers/native/model-catalog";
import { freshProjectQuota, setProjectQuotaRunnerForTests } from "../../server/usage/project-quota";
import { startDriver } from "./driver-subagent";

type Args = Record<string, any>; // allow-any: the JSON of a step, read by both sides
type Step = [string, Args?];
interface Timings { waitPollMs?: number; waitDeadlineMs?: number; spendWatchMs?: number }

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-subagent-")));
const bunData = join(root, "bun");
const template = join(root, "template");
let templateDb = "";
const transcriptDirs: string[] = [];
const newest = Object.fromEntries(["opus", "sonnet", "fable"].map((f) => [f, newestClaudeId(f as "opus")]));
const repo = resolve(import.meta.dir, "../..");

beforeAll(() => {
  const db = initDatabase(repo, template);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  templateDb = db.filename;
  closeDatabase();
  initDatabase(repo, bunData);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* not opened */ }
  rmSync(root, { recursive: true, force: true });
  for (const d of transcriptDirs) rmSync(d, { recursive: true, force: true });
});

// ── Bun's side, with the fakes of `tests/subagent_support` ──────────────────

/** The shared quota reading of Bun's side, replaced: never the machine's own history. */
let quota: { rows: Array<{ points7d: number | null; weighted7d: number }>; pointsPerUsd: number | null } = { rows: [], pointsPerUsd: null };
async function quotaReading(next: Partial<typeof quota>): Promise<null> {
  quota = { ...quota, ...next };
  const { rows, pointsPerUsd } = quota;
  setProjectQuotaRunnerForTests(async () => ({ quotaHistory: true, projects: rows.map((r) => ({ projectId: null, ...r })), rates: { pointsPerUsd } }) as never);
  await freshProjectQuota(getDatabase());
  return null;
}

function bunSide(timings: Timings) {
  const world = {
    route: { mode: "turn", status: 0, error: null as string | null, cents: 0 }, engineDown: false, busy: [] as string[], background: [] as string[],
    resumable: false, handler: true, parkOk: false, live: [] as Args[],
    topics: {} as Record<string, Args>, messages: {} as Record<string, Args[]>, notices: [] as Args[], archived: [] as string[], aborts: [] as string[],
    logs: [] as string[], chatCalls: 0, cliStopped: [] as string[], orphans: [] as string[], deletedRows: [] as string[],
  };
  const env: string[] = [];
  const streams = new Map<string, { turnId: string; release: (() => void) | null }>();
  const settle: Args[] = [];
  const db = () => getDatabase();

  const finish = (sessionKey: string, end: string, cause?: string, detail?: string) => {
    const s = streams.get(sessionKey);
    if (!s?.release) return;
    const release = s.release;
    s.release = null;
    recordTurnEnd(sessionKey, { end: end as never, ...(cause ? { cause: cause as never } : {}), ...(detail ? { detail } : {}), turnId: s.turnId });
    release();
  };
  const engineTurn = (sessionKey: string, turnId: string, text: string, cents: number) => {
    const now = new Date().toISOString();
    const row = { id: `${turnId}-a`, role: "assistant", content: "done", timestamp: now, usagePromptTokens: 1000, usageCompletionTokens: 100, cacheReadTokens: 800, costCents: cents };
    (world.messages[sessionKey] ??= []).push({ id: turnId, role: "user", content: text, timestamp: now }, row);
    db().query("INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens) VALUES (?, ?, 'assistant', 'done', ?, ?, 1000, 100)")
      .run(row.id, sessionKey, now, cents);
  };

  runtime.configureSubagentRuntime({
    liveChildren: () => world.live as never,
    adoptTranscriptId: () => {},
    readLines: async (child) => {
      if (!child.claudeSessionId) return null;
      const file = Bun.file(claudeTranscriptPath(child.cwd, child.claudeSessionId));
      return (await file.exists()) ? (await file.text()).split("\n") : null;
    },
    branchOf: () => null,
    park: (child, _idle, beforeKill) => {
      if (!world.parkOk) return false;
      beforeKill();
      world.live = world.live.filter((c) => c.id !== child.id);
      return true;
    },
    broadcast: () => {},
    handler: () => (world.handler ? (info) => { world.notices.push(JSON.parse(JSON.stringify(info))); settle.push(info as never); } : null),
  });
  native.setCliChildStopper((id) => { world.cliStopped.push(id); });
  native.configureNativeSubagents({
    route: async (req, _url, pathname) => {
      if (pathname === "/api/chat/abort") {
        const body = await req.json() as { sessionKey: string };
        world.aborts.push(body.sessionKey);
        finish(body.sessionKey, "cancelled", "user");
        return new Response("{}", { status: 200 });
      }
      world.chatCalls += 1;
      const route = { ...world.route };
      const body = await req.json() as { sessionKey: string; messages: Array<{ content: string }>; clientMessageId: string };
      if (route.mode === "null") return null;
      if (route.mode === "throw") throw new Error(route.error ?? "boom");
      if (route.mode === "refuse") return new Response(JSON.stringify(route.error ? { error: route.error } : {}), { status: route.status });
      if (route.mode === "noturn") return new Response(null, { status: 200 });
      const turnId = body.clientMessageId;
      const entry = { turnId, release: null as (() => void) | null };
      const gate = new Promise<void>((r) => { entry.release = r; });
      streams.set(body.sessionKey, entry);
      recordTurnStart(body.sessionKey, turnId, { byPerson: false, key: turnId });
      engineTurn(body.sessionKey, turnId, body.messages[0]!.content, route.cents);
      return new Response(new ReadableStream({ async start(c) { await gate; c.close(); } }), { status: 200 });
    },
    isBusy: (k) => world.busy.includes(k),
    getTopicBySessionKey: (k) => (world.topics[k] as never) ?? null,
    saveTopic: (t) => { world.topics[(t as { sessionKey: string }).sessionKey] = JSON.parse(JSON.stringify(t)); },
    loadMessages: (k) => (world.messages[k] ?? []) as never,
    engineReady: () => !world.engineDown,
    archive: (t) => { world.archived.push(t.sessionKey); world.topics[t.sessionKey] = { ...t, archived: true }; },
    backgroundWork: (k) => world.background.includes(k),
    stopOrphanServers: (k) => { world.orphans.push(k); },
    cutTurnResumable: async () => world.resumable,
    log: (m) => { world.logs.push(m); },
    ...timings,
  });

  const known = (a: Args) => (p: string) => ((a.known ?? []) as string[]).includes(p);
  const row = (a: Args) => store.getSubagent(db(), a.id)!;
  const transcriptArgs = (a: Args) => ({ cwd: a.cwd as string, claudeSessionId: (a.sessionId ?? null) as string });

  const ops: Record<string, (a: Args) => unknown> = {
    sql: (a) => { db().exec(a.sql); return null; },
    query: (a) => db().query(a.sql).all(),
    world: (a) => {
      for (const [k, v] of Object.entries(a)) {
        if (k === "topics") for (const t of v as Args[]) world.topics[t.sessionKey] = t;
        else if (k === "quota") return quotaReading({ rows: v as never });
        else if (k === "pointsPerUsd") return quotaReading({ pointsPerUsd: v as never });
        else if (k === "dormant") {
          for (const r of v as Args[]) db().query("INSERT INTO terminal_sessions (id, name, cwd, parent_session_key, status, created_at) VALUES (?, 'x', '/p', 'topic:p', 'dormant', ?)").run(r.id, r.created_at);
        } else (world as Args)[k] = v;
      }
      return null;
    },
    env: (a) => {
      for (const k of env.splice(0)) delete process.env[k];
      for (const [k, v] of Object.entries(a)) { env.push(k); process.env[k] = v as string; }
      return null;
    },
    sleep: (a) => Bun.sleep(a.ms).then(() => null),
    dump: () => {
      const dormant = (db().query("SELECT id FROM terminal_sessions").all() as Array<{ id: string }>).map((r) => r.id);
      const deletedRows = seededDormant.filter((id) => !dormant.includes(id));
      return { notices: world.notices, archived: world.archived, aborts: world.aborts, logs: world.logs, chatCalls: world.chatCalls, cliStopped: world.cliStopped, orphans: world.orphans, topics: world.topics, deletedRows };
    },
    caps: () => spend.subagentCaps(db()),
    verdict: (a) => { try { return spend.spendCapVerdict(db(), a.sessionKey, a.caps ?? undefined); } catch (e) { return { error: String(e) }; } },
    raise: (a) => spend.raiseSpendCap(db(), a.owner),
    record: (a) => spend.recordChildTurnUsage(db(), { sessionKey: a.sessionKey, cwd: a.cwd ?? null, model: a.model ?? null }, a.rows),
    outcome: (a) => native.nativeTurnOutcome({ end: a.end ?? null, text: a.text, routeError: a.routeError ?? null, stopped: a.stopped }),
    engineModel: (a) => native.engineModelOf(a.model ?? null),
    preamble: (a) => native.outsideCwdPreamble(a.cwd),
    placeable: (a) => native.placeableUnderKnownProject(a.dir, known(a)),
    place: (a) => native.nativeChildPlace({ explicitCwd: a.explicitCwd ?? null, parentTopic: a.parentTopic ?? null, parentCwd: a.parentCwd ?? null, knownProject: known(a) }),
    runtimeFor: (a) => native.childRuntimeFor(a.asked, () => native.nativeChildPlace({ explicitCwd: a.explicitCwd ?? null, parentTopic: a.parentTopic ?? null, parentCwd: a.parentCwd ?? null, knownProject: known(a) })),
    spawn: (a) => native.spawnNativeChild(a.spawn as never),
    send: (a) => native.sendToNativeChild(row(a), a.input),
    move: (a) => native.moveCliChildToEngine(row(a), a.input, { parentTopic: a.parentTopic ?? null, parentCwd: a.parentCwd ?? null, knownProject: known(a), profileOf: () => null }),
    stop: (a) => native.stopNativeChild(row(a), { archive: a.archive === true }).then(() => null),
    stopOf: (a) => native.stopNativeChildrenOf(a.parent),
    adopt: (a) => native.adoptNativeChildrenAtBoot({ waitMs: a.waitMs, pollMs: a.pollMs }).then(() => null),
    abandon: (a) => { native.abandonCutTurn(a.sessionKey, a.failure); return null; },
    sweepEnded: (a) => native.archiveEndedChildChats(a.now),
    engineRemoved: () => { native.nativeEngineRemoved(); return null; },
    finish: (a) => { finish(a.sessionKey, a.end, a.cause, a.detail); return null; },
    turnStart: (a) => { recordTurnStart(a.sessionKey, a.turnId, { byPerson: a.byPerson === true, key: a.key ?? null }); return null; },
    turnEnd: (a) => { recordTurnEnd(a.sessionKey, a.info); return null; },
    live: (a) => native.liveNativeChildren(a.parent),
    readNative: (a) => native.readNativeChildOutput(row(a), a.since ?? NaN),
    hold: (a) => { runtime.holdForeground(a.id, a.parent, a.ms); return null; },
    release: (a) => { runtime.releaseForeground(a.id); return null; },
    awaits: (a) => runtime.awaitsForegroundChild(a.parent),
    wait: (a) => runtime.waitForegroundLeg(a.id, a.legMs),
    emit: (a) => { runtime.emitChildResult(a.parent, a.result as never, a.exitCode ?? null); return null; },
    settle: (a) => { settle.find((i) => i.childId === a.id && i.turn === a.turn)?.settle(); return null; },
    rowWritten: (a) => { settle.find((i) => i.childId === a.id && i.turn === a.turn)?.markRowWritten(); return null; },
    wake: (a) => runtime.subagentWakeState(a.parent),
    limit: (a) => runtime.subagentLimitRefusal(a.parent, { depth: a.depth, childIds: a.childIds }, { skipMemory: a.skipMemory }),
    childEnd: (a) => { runtime.reportChildEnd(a.child as never, a.exitCode ?? null, a.ending); return null; },
    boot: () => { runtime.bootChildSweep(); return null; },
    forget: () => { runtime._forgetSubAgentMemory(); return null; },
    stopHook: (a) => { runtime.noteSubAgentStopHook(a.sessionId); return null; },
    retire: (a) => runtime.retireIdleSubAgents(a),
    seeded: (a) => { runtime.noteChildSeeded(a.id, { working: a.working }); return null; },
    steered: (a) => { runtime.noteChildSteered(a.id); return null; },
    phase: (a) => runtime.childPhase(a.id),
    cliPhase: (a) => runtime.cliChildPhaseNow({ id: a.id, turnsReported: a.turnsReported, ...transcriptArgs(a) }),
    parentModel: (a) => runtime.parentTranscriptModel(transcriptArgs(a)),
    read: (a) => runtime.readAgentOutput({ id: "c", ...transcriptArgs(a) }, a.since ?? NaN, async () => a.buffer),
  };
  const seededDormant: string[] = [];

  return {
    async ask(op: string, a: Args): Promise<unknown> {
      if (op === "world" && a.dormant) seededDormant.push(...(a.dormant as Args[]).map((r) => r.id));
      // Through JSON, as the driver's answers come.
      return JSON.parse(JSON.stringify((await ops[op]!(a)) ?? null));
    },
    stop() {
      ops.env!({});
      setProjectQuotaRunnerForTests(async () => ({ quotaHistory: true, projects: [] }) as never);
      native._resetNativeSubagents();
      runtime._forgetSubAgentMemory();
      resetTurnEndRegistry();
    },
  };
}

// ── One scenario on both ────────────────────────────────────────────────────

const TABLES = {
  subagents: "SELECT id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, state, turns_reported, reported_at IS NOT NULL AS reported, ended_at IS NOT NULL AS ended, runtime, session_key, tools, runtime_reason, pending_results FROM subagents ORDER BY id",
  turns: "SELECT subagent_id, turn_id, status FROM subagent_reported_turns ORDER BY subagent_id, rowid",
  usage: "SELECT session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd, purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, measured, project_path FROM usage_records ORDER BY rowid",
  raises: "SELECT parent_session_key, steps FROM subagent_cap_raise ORDER BY parent_session_key",
};

/** Times and the random turn keys differ by nature: names by order of appearance. */
function normalize(value: unknown, keys = new Map<string, string>()): unknown {
  if (typeof value === "string") {
    return value
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
      .replace(/drive:[0-9a-f-]{36}/g, (k) => keys.get(k) ?? keys.set(k, `drive:#${keys.size}`).get(k)!);
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, keys));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "pending_results" && typeof v === "string" ? normalize(JSON.parse(v), keys) : normalize(v, keys)]));
  }
  return value;
}

const WIPE = ["subagents", "subagent_reported_turns", "subagent_started_turns", "subagent_cap_raise", "messages", "usage_records", "terminal_sessions", "topics"];

let scenarios = 0;
async function both(steps: Step[], opts: { timings?: Timings; transcripts?: Record<string, object[]>; cwd?: string; anyNoticeOrder?: boolean } = {}) {
  const n = ++scenarios;
  const dbDir = join(root, `rust-${n}`);
  mkdirSync(dbDir, { recursive: true });
  const db = join(dbDir, "t.db");
  copyFileSync(templateDb, db);
  const bunDb = getDatabase();
  for (const t of WIPE) bunDb.run(`DELETE FROM ${t}`);
  bunDb.run("UPDATE app_settings SET subagent_cap_unit = NULL, subagent_child_cap = NULL, subagent_chain_cap = NULL, subagent_parent_cap = NULL WHERE id = 1");

  // The same transcripts for both: Bun finds them where the CLI files them, the driver in a folder of its own.
  const rustTranscripts = join(dbDir, "transcripts");
  mkdirSync(rustTranscripts, { recursive: true });
  const cwd = opts.cwd ?? join(root, `cwd-${n}`);
  const write = (id: string, lines: object[], append = false) => {
    const text = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
    const bunPath = claudeTranscriptPath(cwd, id);
    mkdirSync(dirname(bunPath), { recursive: true });
    transcriptDirs.push(dirname(bunPath));
    for (const p of [bunPath, join(rustTranscripts, `${id}.jsonl`)]) (append ? appendFileSync : writeFileSync)(p, text);
  };
  for (const [id, lines] of Object.entries(opts.transcripts ?? {})) write(id, lines);

  await quotaReading({ rows: [], pointsPerUsd: null });
  const bun = bunSide(opts.timings ?? {});
  const rust = startDriver({ db, transcripts: rustTranscripts, timings: opts.timings ?? {}, newest });
  const got: { bun: unknown[]; rust: unknown[] } = { bun: [], rust: [] };
  try {
    for (const [op, args = {}] of steps) {
      if (op === "append") { write(args.id, args.lines, true); continue; }
      const sleeping = op === "sleep";
      const [b, r] = sleeping ? await Promise.all([bun.ask(op, args), rust.ask(op, args)]) : [await bun.ask(op, args), await rust.ask(op, args)];
      got.bun.push([op, b]);
      got.rust.push([op, r]);
    }
    for (const [name, sql] of Object.entries(TABLES)) {
      got.bun.push([name, await bun.ask("query", { sql })]);
      got.rust.push([name, await rust.ask("query", { sql })]);
    }
    got.bun.push(["dump", await bun.ask("dump", {})]);
    got.rust.push(["dump", await rust.ask("dump", {})]);
  } finally {
    bun.stop();
    rust.stop();
  }
  // Children whose timers fire in the same millisecond report in either order.
  if (opts.anyNoticeOrder) {
    for (const side of [got.bun, got.rust]) (side.at(-1) as [string, { notices: Args[] }])[1].notices.sort((a, b) => a.childId.localeCompare(b.childId));
  }
  expect(normalize(got.rust)).toEqual(normalize(got.bun));
  const dump = got.bun.at(-1) as [string, { notices: Args[]; archived: string[] }];
  return { results: got.bun as Array<[string, any]>, ...dump[1] }; // allow-any: answers read by the sanity checks
}

// ── Scenarios ───────────────────────────────────────────────────────────────

const spawnArgs = (id: string, extra: Args = {}): Step => ["spawn", {
  spawn: {
    id, parentSessionKey: "topic:parent", name: `Child ${id}`, prompt: "work", cwd: "/work/p", parentTopic: null, projectPath: null, worktreeId: null,
    branch: null, model: "claude-sonnet-5-5", effort: null, agentType: null, instructions: null, tools: null, promptSnippet: "work", ...extra,
  },
}];
const key = (id: string) => `topic:${id.slice(0, 8)}`;
const settleStep: Step = ["sleep", { ms: 150 }];
const finish = (id: string, end = "end_turn", extra: Args = {}): Step => ["finish", { sessionKey: key(id), end, ...extra }];
const add = (id: string, parent: string, extra: Args = {}): Step => {
  const v = { sessionKey: `topic:${id}`, state: "running", runtime: "topics", cwd: "/p", created: new Date().toISOString(), ...extra };
  const q = (s: unknown) => (s == null ? "NULL" : `'${s}'`);
  return ["sql", { sql: `INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state, claude_session_id, ended_at, turns_reported) VALUES ('${id}', '${parent}', 'n-${id}', '${v.cwd}', '${v.created}', '${v.runtime}', ${q(v.runtime === "topics" ? v.sessionKey : null)}, '${v.state}', ${q(v.claudeSessionId)}, ${q(v.endedAt)}, ${v.turns ?? 0})` }];
};
let messageId = 0;
const msg = (sessionKey: string, cents: number, ageMs = 0, tokens = 0): Step => ["sql", {
  sql: `INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens, cache_creation_tokens) VALUES ('pm${++messageId}', '${sessionKey}', 'assistant', 'x', '${new Date(Date.now() - ageMs).toISOString()}', ${cents}, ${tokens}, ${tokens / 10}, ${tokens / 2}, ${tokens / 4})`,
}];

describe("pure decisions", () => {
  test("turn outcomes", async () => {
    const ends: Args[] = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled", "error"].flatMap((end) => [
      { end }, { end, cause: "user" }, { end, cause: "watchdog" }, { end, cause: "stall" }, { end, cause: "wall-clock" }, { end, cause: "superseded" },
      { end, cause: "server-shutdown" }, { end, detail: "why" }, { end, detail: "" },
    ]);
    const steps: Step[] = [...ends, null].flatMap((end) => [false, true].flatMap((stopped) => [null, "", "the route said no"].map((routeError): Step => ["outcome", { end, text: " \uFEFF words\n", routeError, stopped }])));
    await both(steps);
  });

  test("models, places and runtimes", async () => {
    const models = ["opus", "Opus[1M]", " sonnet ", "sonnet[1m]", "fable[1m]", "haiku[1m]", "claude-x-1", "", null, "gpt[1m]"];
    const topics = [null, { projectPath: "/known", worktreeId: "wt" }, { projectPath: "/elsewhere" }, {}];
    const places = [null, "", "/known", "/unknown", "/elsewhere"];
    const steps: Step[] = models.map((model): Step => ["engineModel", { model }]);
    steps.push(["preamble", { cwd: "/some/dir" }]);
    for (const parentTopic of topics) for (const explicitCwd of places) for (const parentCwd of places) {
      const a = { explicitCwd, parentTopic, parentCwd, known: ["/known"] };
      steps.push(["place", a], ["runtimeFor", a], ["runtimeFor", { ...a, asked: "claude-code" }]);
    }
    for (const asked of ["topics", "other", 7, null, true, ["a", "b"], { x: 1 }]) steps.push(["runtimeFor", { asked, known: [] }]);
    steps.push(["world", { engineDown: true }], ["runtimeFor", { known: [] }], ["runtimeFor", { asked: "claude-code", known: [] }], ["runtimeFor", { asked: "nope", known: [] }]);
    await both(steps);
  });

  test("worktrees of a known project", async () => {
    const base = join(root, "git");
    const main = join(base, "main");
    const wt = join(base, "wt");
    const bad = join(base, "bad");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    mkdirSync(join(wt, "sub"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, ".git"), "not a pointer\n");
    const dirs = [main, join(main, "a", "b"), wt, join(wt, "sub"), join(wt, "..", "main"), bad, base, "/", "relative/path", ""];
    await both(dirs.flatMap((dir) => [[main], [wt], [base], []].map((known): Step => ["placeable", { dir, known }])));
  });
});

describe("spend", () => {
  test("caps from environment, settings and defaults", async () => {
    const settings = [
      "NULL, NULL, NULL, NULL", "'currency', NULL, NULL, 80", "'points', 3.5, 0, NULL", "'bananas', -1, 'x', 2", "'pct', 1, 2, 3",
    ].map((v): Step => ["sql", { sql: `UPDATE app_settings SET (subagent_cap_unit, subagent_child_cap, subagent_chain_cap, subagent_parent_cap) = (${v}) WHERE id = 1` }]);
    const envs: Args[] = [
      {}, { TOPICS_SUBAGENT_CAP_USD: "2" }, { TOPICS_SUBAGENT_CAP_UNIT: "points", TOPICS_SUBAGENT_CAP_PCT: " 0x10 " },
      { TOPICS_SUBAGENT_CAP_UNIT: "nope", TOPICS_SUBAGENT_PARENT_CAP_USD: "1e1" }, { TOPICS_SUBAGENT_CHAIN_CAP_PCT: "-3", TOPICS_SUBAGENT_CHAIN_CAP_USD: "Infinity" },
      { TOPICS_SUBAGENT_CAP_UNIT: "currency", TOPICS_SUBAGENT_CAP_USD: "  ", TOPICS_SUBAGENT_CHAIN_CAP_USD: "7" },
    ];
    await both(settings.flatMap((s) => [s, ...envs.flatMap((e): Step[] => [["env", e], ["caps"]])]));
  });

  test("verdicts over a tree of children, with and without a quota reading", async () => {
    const tree: Step[] = [
      add("c1", "topic:chat"), add("g1", "topic:c1"), add("c2", "topic:chat"), add("c3", "topic:chat", { state: "retired" }),
      msg("topic:c1", 125, 0, 1000), msg("topic:g1", 600, 0, 5000), msg("topic:c2", 0.5, 0, 77), msg("topic:c3", 2500, 3 * 86_400_000, 100), msg("topic:chat", 90000),
    ];
    const caps: Args[] = [null as never, ...["currency", "pct", "points", undefined].flatMap((unit) => [0, 0.005, 1.25, 5, 7.25, 1000].flatMap((n) => [
      { unit, child: n, chain: 0 }, { unit, child: 0, chain: n }, { unit, child: 0, chain: 0, parent: n }, { unit, child: n, chain: n, parent: n },
    ]))];
    const look: Step[] = ["topic:c1", "topic:g1", "topic:c3", "topic:chat", "topic:nobody"].flatMap((sessionKey) => caps.map((c): Step => ["verdict", { sessionKey, caps: c }]));
    await both([
      ...tree, ...look,
      ["world", { quota: [{ points7d: 3, weighted7d: 2500 }, { points7d: null, weighted7d: 500 }] }], ...look,
      ["raise", { owner: "topic:g1" }], ["raise", { owner: "topic:chat" }], ["raise", { owner: "topic:free" }], ...look,
      // A reading that cannot tell keeps the last ratio; so does one with no rows.
      ["world", { quota: [{ points7d: null, weighted7d: 900 }] }], ...look, ["world", { quota: [] }], ...look,
      // A currency ceiling said in shares of the week, from a week's worth down to under a hundredth.
      ...[1e-6, 0.004, 0.0333, 0.5, 3, 250].flatMap((pointsPerUsd): Step[] => [["world", { pointsPerUsd }], ...look]),
    ]);
  });

  test("the ledger row of a turn", async () => {
    const row = (extra: Args) => ({ id: "a", role: "assistant", content: "", timestamp: "2026-01-01T00:00:00.000Z", ...extra });
    const sets = [
      [row({ usagePromptTokens: 1000, usageCompletionTokens: 100, cacheReadTokens: 800, costCents: 120 }), row({ usagePromptTokens: 5, cacheCreationTokens: 3, cacheCreation1hTokens: 2, costCents: 30, model: "m2" })],
      [row({})], [], [row({ usageCompletionTokens: 1, model: "" })],
    ];
    await both([
      ["sql", { sql: "INSERT INTO topics (id, name, slug, created_at, updated_at, session_key) VALUES ('t-1', 't', 't', '2026-01-01', '2026-01-01', 'topic:led')" }],
      ...sets.flatMap((rows): Step[] => [["record", { sessionKey: "topic:led", cwd: "/w", model: "m1", rows }], ["record", { sessionKey: "topic:other", cwd: null, model: null, rows }]]),
    ]);
  });
});

describe("a native child, driven", () => {
  for (const [name, end, extra] of [
    ["completed", "end_turn", {}], ["cut by the person", "cancelled", { cause: "user" }], ["cut by the watchdog", "cancelled", { cause: "watchdog" }],
    ["out of tokens", "max_tokens", {}], ["an error", "error", { detail: "upstream" }], ["a refusal", "refusal", {}],
  ] as Array<[string, string, Args]>) {
    test(`spawn and end: ${name}`, async () => {
      const got = await both([
        ["world", { route: { mode: "turn", cents: 120 } }],
        spawnArgs("aaaaaaaa1", { parentTopic: { color: "#111", autonomyLevel: "yolo", standalone: true }, projectPath: "/work/p", worktreeId: "w1" }),
        ["live", { parent: "topic:parent" }], settleStep, finish("aaaaaaaa1", end, extra), settleStep,
        ["live", { parent: "topic:parent" }], ["readNative", { id: "aaaaaaaa1", since: 0 }], ["readNative", { id: "aaaaaaaa1", since: 99 }], ["wake", { parent: "topic:parent" }],
        ["settle", { id: "aaaaaaaa1", turn: 1, status: end === "end_turn" ? "completed" : end === "cancelled" ? "stopped" : "failed" }],
      ]);
      expect(got.notices.length).toBe(1);
    });
  }

  for (const mode of ["refuse", "noturn", "throw", "null"]) {
    test(`a route that answers ${mode}, on a spawn and on a send`, async () => {
      const route = { mode, status: 409, error: "a turn is in flight", cents: 1 };
      const got = await both([
        ["world", { route }], spawnArgs("bbbbbbbb1"), settleStep,
        ["send", { id: "bbbbbbbb1", input: "again" }], settleStep,
        ["world", { route: { mode: "turn", cents: 1 } }], ["send", { id: "bbbbbbbb1", input: "now" }], finish("bbbbbbbb1"), settleStep,
      ]);
      expect(got.notices.length).toBe(2);
    });
  }

  test("a send while working, then a second turn", async () => {
    await both([
      spawnArgs("cccccccc1"), settleStep, ["send", { id: "cccccccc1", input: "too soon" }], finish("cccccccc1"), settleStep,
      ["send", { id: "cccccccc1", input: "next" }], ["live", { parent: "topic:parent" }], finish("cccccccc1"), settleStep,
    ]);
  });

  test("the spend ceiling stops a running child, and a spent chat starts none", async () => {
    const got = await both([
      ["env", { TOPICS_SUBAGENT_CAP_USD: "0.5", TOPICS_SUBAGENT_PARENT_CAP_USD: "2" }], ["world", { route: { mode: "turn", cents: 300 } }],
      spawnArgs("dddddddd1"), ["sleep", { ms: 400 }], spawnArgs("eeeeeeee1"), settleStep, ["send", { id: "eeeeeeee1", input: "again" }], settleStep,
    ], { timings: { spendWatchMs: 20 } });
    expect(got.notices.length).toBe(2);
  });

  test("a stop of the tree: grandchild, CLI child, then the person reopens", async () => {
    const got = await both([
      spawnArgs("ffffffff1"), settleStep,
      spawnArgs("99999999g", { parentSessionKey: key("ffffffff1") }), settleStep,
      add("cli-1", key("ffffffff1"), { runtime: "claude-code" }),
      ["stop", { id: "ffffffff1", archive: true }], ["sleep", { ms: 300 }],
      ["live", { parent: "topic:parent" }],
      ["turnStart", { sessionKey: key("ffffffff1"), turnId: "machine-turn" }], ["live", { parent: "topic:parent" }],
      ["turnEnd", { sessionKey: key("ffffffff1"), info: { end: "end_turn" } }], settleStep,
      ["turnStart", { sessionKey: key("ffffffff1"), turnId: "person-turn", byPerson: true }], ["live", { parent: "topic:parent" }],
      ["turnEnd", { sessionKey: key("ffffffff1"), info: { end: "end_turn", turnId: "another" } }],
      ["turnEnd", { sessionKey: key("ffffffff1"), info: { end: "end_turn", turnId: "person-turn" } }], settleStep,
    ], { anyNoticeOrder: true });
    expect(got.notices.length).toBeGreaterThan(1);
  });

  test("a person's Stop on the parent", async () => {
    await both([
      spawnArgs("11111111a"), spawnArgs("22222222a"), settleStep, ["stopOf", { parent: "topic:parent" }], ["sleep", { ms: 300 }],
      ["stopOf", { parent: "topic:parent" }], ["send", { id: "11111111a", input: "back" }], finish("11111111a"), settleStep,
    ]);
  });

  test("a shutdown, then the boot's adoption finds nothing to resume", async () => {
    await both([
      spawnArgs("33333333a"), settleStep, finish("33333333a", "cancelled", { cause: "server-shutdown" }), settleStep,
      add("waiting", "topic:x"), add("stale", "topic:x", { state: "stopped" }),
      ["sql", { sql: "INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('waiting', 't1', '2026-01-01T00:00:00.000Z')" }],
      ["sql", { sql: "INSERT INTO subagent_reported_turns (subagent_id, turn_id, status, reported_at) VALUES ('waiting', 't1', 'completed', '2026-01-01T00:00:00.000Z')" }],
    ]);
  });

  test("cut turns: abandoned, lost at adoption, kept when resumable, failed with the engine", async () => {
    const cut = (id: string): Step => ["sql", { sql: `INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('${id}', 't-${id}', '${new Date().toISOString()}')` }];
    await both([
      add("k1", "topic:x"), cut("k1"), ["abandon", { sessionKey: "topic:k1" }], settleStep, ["abandon", { sessionKey: "topic:k1" }],
      add("k2", "topic:x"), cut("k2"), ["abandon", { sessionKey: "topic:k2", failure: "no engine" }], settleStep,
      add("k3", "topic:x"), cut("k3"), ["world", { resumable: true }], ["adopt", { waitMs: 20, pollMs: 5 }], settleStep,
      ["world", { resumable: false }], ["adopt", { waitMs: 20, pollMs: 5 }], settleStep,
      add("k4", "topic:x"), cut("k4"), ["engineRemoved"], settleStep,
    ]);
  });

  test("a child waiting on its own work: closed when the work ends, or at the deadline", async () => {
    const got = await both([
      ["world", { background: [key("44444444a"), key("55555555a")] }],
      spawnArgs("44444444a"), settleStep, finish("44444444a"), settleStep, ["live", { parent: "topic:parent" }], ["wake", { parent: "topic:parent" }],
      ["world", { background: [key("55555555a")] }], settleStep,
      spawnArgs("55555555a"), settleStep, finish("55555555a"), ["sleep", { ms: 900 }],
    ], { timings: { waitPollMs: 20, waitDeadlineMs: 360 } });
    expect(got.notices.length).toBe(3);
  });

  test("moving a CLI child to the engine", async () => {
    const got = await both([
      add("66666666a", "topic:parent", { runtime: "claude-code", state: "stopped", cwd: "/outside", turns: 2 }),
      ["move", { id: "66666666a", input: "more", known: ["/proj"] }],
      ["move", { id: "66666666a", input: "more", known: ["/proj"], parentTopic: { projectPath: "/proj" } }], settleStep, finish("66666666a"), settleStep,
      add("77777777a", "topic:parent", { runtime: "claude-code", state: "stopped" }),
      ["sql", { sql: "UPDATE subagents SET runtime_reason = 'asked' WHERE id = '77777777a'" }],
      ["move", { id: "77777777a", input: "more" }],
    ]);
    expect(got.notices.length).toBe(1);
  });

  test("the sweep of ended chats", async () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
    const ids = [["old-failed", "topic:parent", "retired", 30], ["old-stopped", "topic:parent", "stopped", 30], ["recent", "topic:parent", "retired", 2], ["orphan", "topic:gone", "lost", 1], ["held", "topic:parent", "retired", 40], ["pending", "topic:parent", "retired", 40], ["busy", "topic:parent", "retired", 40]] as const;
    const topics = ids.map(([id]) => ({ sessionKey: `topic:${id}`, archived: false, ...(id === "held" ? { listed: true, projectPath: "/p" } : {}) }));
    const got = await both([
      ...ids.map(([id, parent, state, h]) => add(id, parent, { state, endedAt: ago(h) })),
      ["sql", { sql: `INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('pending', 't', '${ago(1)}')` }],
      ["world", { busy: ["topic:busy"], topics: [...topics, { sessionKey: "topic:gone", archived: true }, { sessionKey: "topic:parent", archived: false }] }],
      ["sweepEnded", { now }], ["sweepEnded", { now }],
    ]);
    expect(got.archived.length).toBe(3);
  });
});

const prompt = { type: "user", message: { content: "go" } };
const answer = (text: string) => ({ type: "assistant", message: { model: "claude-m", stop_reason: "end_turn", content: [{ type: "text", text }] } });
const result = (turn: number, status = "completed") => ({ agentId: "r1", name: "n", turn, status, partial: false, text: `t${turn}`, model: null, agentType: null, durationMs: null, cwd: "/p", branch: null });

describe("the runtime", () => {
  test("a foreground hold, its collection and its deadline", async () => {
    const got = await both([
      add("r1", "topic:p"), ["hold", { id: "r1", parent: "topic:p", ms: 5000 }], ["awaits", { parent: "topic:p" }], ["awaits", { parent: "topic:q" }],
      ["wait", { id: "r1", legMs: 30 }], ["emit", { parent: "topic:p", result: result(1) }], ["emit", { parent: "topic:p", result: result(1) }],
      ["wake", { parent: "topic:p" }], ["wait", { id: "r1", legMs: 30 }], ["wait", { id: "r1", legMs: 30 }],
      ["hold", { id: "r1", parent: "topic:p", ms: 50 }], ["emit", { parent: "topic:p", result: result(2) }], ["sleep", { ms: 150 }], ["wake", { parent: "topic:p" }],
      ["rowWritten", { id: "r1", turn: 2, status: "completed" }], ["settle", { id: "r1", turn: 2, status: "completed" }], ["wake", { parent: "topic:p" }],
      ["emit", { parent: "pty-parent", result: result(3) }], ["emit", { parent: "topic:p", result: result(4, "undelivered") }],
    ]);
    expect(got.notices.length).toBe(2);
  });

  test("limits and depth", async () => {
    await both([
      add("d1", "topic:chat"), add("d2", "topic:d1"), add("cli", "topic:chat", { runtime: "claude-code" }), add("cli2", "cli", { runtime: "claude-code" }),
      ...["topic:chat", "topic:d1", "topic:d2", "cli", "cli2"].flatMap((parent) => [0, 1, 2].map((depth): Step => ["limit", { parent, depth, childIds: ["x"], skipMemory: true }])),
    ]);
  });

  test("a CLI child's turns, read from its transcript", async () => {
    const cwd = join(root, "cli-watch");
    const sid = "11111111-2222-3333-4444-555555555555";
    const got = await both([
      add("w1", "topic:p", { runtime: "claude-code", cwd, claudeSessionId: sid }),
      ["cliPhase", { id: "w1", cwd, sessionId: sid, turnsReported: 0 }],
      ["world", { live: [{ id: "w1", name: "w", cwd, createdAt: new Date().toISOString(), claudeSessionId: sid, parentSessionKey: "topic:p" }] }],
      ["stopHook", { sessionId: sid }], ["sleep", { ms: 500 }], ["phase", { id: "w1" }], ["wake", { parent: "topic:p" }],
      ["stopHook", { sessionId: sid }], ["sleep", { ms: 500 }],
      ["append", { id: sid, lines: [prompt] }], ["stopHook", { sessionId: sid }], ["sleep", { ms: 500 }], ["phase", { id: "w1" }],
      ["append", { id: sid, lines: [answer("second")] }], ["stopHook", { sessionId: sid }], ["sleep", { ms: 500 }], ["phase", { id: "w1" }],
      ["parentModel", { cwd, sessionId: sid }], ["parentModel", { cwd, sessionId: "none" }],
      ["read", { cwd, sessionId: sid, since: 0, buffer: "raw" }], ["read", { cwd, sessionId: sid, since: 40, buffer: "raw" }],
      ["read", { cwd, sessionId: sid, since: 1e9, buffer: "raw" }], ["read", { cwd, sessionId: "missing", since: 3, buffer: "raw" }], ["read", { cwd, sessionId: null, buffer: "raw" }],
      ["steered", { id: "w1" }], ["phase", { id: "w1" }], ["steered", { id: "nobody" }], ["phase", { id: "nobody" }],
      ["seeded", { id: "w2", working: false }], ["phase", { id: "w2" }], ["seeded", { id: "w2", working: true }], ["phase", { id: "w2" }],
    ], { cwd, transcripts: { [sid]: [prompt, answer("first")] } });
    expect(got.notices.length).toBe(2);
  }, 30_000);

  test("retiring an idle CLI child", async () => {
    const live = (id: string) => ({ id, name: id, cwd: "/p", createdAt: new Date().toISOString(), parentSessionKey: "topic:p" });
    await both([
      add("i1", "topic:p", { runtime: "claude-code" }), add("i2", "topic:p", { runtime: "claude-code" }),
      ["world", { live: [live("i1"), live("i2")] }], ["retire", { idleMs: 0 }],
      ["emit", { parent: "topic:p", result: { ...result(1), agentId: "i1" } }], ["emit", { parent: "topic:p", result: { ...result(1, "undelivered"), agentId: "i2" } }],
      ["phase", { id: "i1" }], ["retire", { idleMs: 0 }], ["world", { parkOk: true }], ["retire", { idleMs: 60_000 }],
      ["hold", { id: "i1", parent: "topic:p", ms: 5000 }], ["retire", { idleMs: 0 }], ["release", { id: "i1" }], ["retire", { idleMs: 0 }],
    ]);
  });

  test("a child's end: stopped, closed, lost at boot, reloaded", async () => {
    const cwd = join(root, "cli-end");
    const child = (id: string, claudeSessionId: string | null) => ({ id, name: id, cwd, createdAt: new Date().toISOString(), ...(claudeSessionId ? { claudeSessionId } : {}), parentSessionKey: "topic:p" });
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const got = await both([
      add("e1", "topic:p", { runtime: "claude-code", cwd }), add("e2", "topic:p", { runtime: "claude-code", cwd }), add("e3", "topic:p", { runtime: "claude-code", cwd }),
      add("e4", "topic:p", { runtime: "claude-code", cwd, state: "retired" }), add("e5", "topic:p", { runtime: "claude-code", cwd }),
      add("gone", "topic:p", { runtime: "claude-code", cwd, state: "stopped", endedAt: old }),
      // A result still owed when the process restarted: the boot sends it again.
      add("r9", "topic:p", { state: "retired" }), ["emit", { parent: "topic:p", result: { ...result(1), agentId: "r9" } }], ["forget"],
      ["childEnd", { child: child("e1", "s-done"), ending: "stopped" }], ["childEnd", { child: child("e2", "s-cut"), ending: "closed", exitCode: 1 }],
      ["childEnd", { child: child("e3", "s-done"), ending: "reloaded" }], ["childEnd", { child: child("e4", "s-done"), ending: "exited" }],
      ["sleep", { ms: 2800 }],
      ["world", { dormant: [{ id: "gone", created_at: old }, { id: "unknown-old", created_at: old }, { id: "unknown-new", created_at: new Date().toISOString() }, { id: "e5", created_at: old }] }],
      ["boot"], ["boot"], ["sleep", { ms: 2800 }], ["wake", { parent: "topic:p" }],
    ], { cwd, anyNoticeOrder: true, transcripts: { "s-done": [prompt, answer("all done")], "s-cut": [prompt] } });
    expect(got.notices.length).toBeGreaterThan(2);
  }, 30_000);
});
