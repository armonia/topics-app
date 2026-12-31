/**
 * @covers RUSTSRV-05
 * The Rust attention area against Bun's own code, on the same inputs: the pure
 * pieces, the store on a real SQLite database with Bun's migrations (frames,
 * effects and table rows), the card sync, the boot, the external waits and the
 * waiting inbox. Hand-written scenarios and seeded random ones.
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/attention.test.ts
 */
import type { OpenQuestion } from "../../../shared/open-questions";
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver";

const REPO = join(import.meta.dir, "../../..");
const START = 1_767_225_600_000;

// ── Stand-ins for what the area does not own, the same as `attention/fake.rs` ──

type Json = any;
const world = {
  log: [] as Json[], recorded: new Set<string>(), sources: {} as Json,
  hold: null as null | ((change: Json) => void),
};
const canonical = (v: Json): Json =>
  Array.isArray(v) ? v.map(canonical)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((k) => v[k] != null).sort().map((k) => [k, canonical(v[k])]))
      : v;
const listed = (name: string, key: string) => (world.sources[name] ?? []).includes(key);
const taskGet = (id: string) => {
  if (listed("broken", id)) throw new Error("boom");
  const reason = world.sources.waits?.[id];
  return { task: { waitOnPerson: reason ? { reason } : null }, comments: [] };
};

// `mock.module` holds for the whole `bun test` process: the other parity files
// must find these modules as they were.
const stubbed: Array<[string, Record<string, unknown>]> = [];
async function stub(path: string, over: Record<string, unknown>) {
  const full = join(REPO, path);
  const original = { ...(await import(full)) };
  stubbed.push([full, original]);
  mock.module(full, () => ({ ...original, ...over }));
}
await stub("server/push-triggers.ts", {
  buildAnnouncement: (fact: Json) => {
    const said = JSON.stringify(canonical(fact));
    return { record: { kind: fact.kind, title: fact.subject, body: said, dedupeKey: said }, push: { title: fact.kind, body: said, url: "/x" } };
  },
});
await stub("server/services/tasks.ts", { createTaskService: () => ({ get: taskGet }) });
await stub("server/lib/ask-answer-routing.ts", { recentActiveRows: () => [] });
await stub("server/lib/question-outlives-asker.ts", { toolCallWaitingOnRows: (_: unknown, id: string) => listed("plans", id) });
await stub("server/lib/human-hold-events.ts", { onHumanHoldChange: (fn: (c: Json) => void) => { world.hold = fn; return () => {}; } });
await stub("server/db/notification-log.ts", {
  updateNotificationByDedupeKey: (key: string, patch: { title: string; body?: string }) => {
    const found = world.recorded.has(key);
    world.log.push(["update", key, patch.title, patch.body ?? "", found]);
    return found;
  },
});

const store = await import(join(REPO, "server/attention/store.ts"));
const compose = await import(join(REPO, "server/attention/compose.ts"));
const aging = await import(join(REPO, "server/attention/aging.ts"));
const processEnd = await import(join(REPO, "server/attention/process-end.ts"));
const background = await import(join(REPO, "server/attention/background-tasks.ts"));
const external = await import(join(REPO, "server/attention/external-waits.ts"));
const needsYou = await import(join(REPO, "server/attention/needs-you.ts"));
const waiting = await import(join(REPO, "server/attention/waiting-items.ts"));
const wire = await import(join(REPO, "server/attention/wire.ts"));
const terminal = await import(join(REPO, "server/attention/terminal-turns.ts"));
const owner = await import(join(REPO, "server/attention/owner-notices.ts"));
const system = await import(join(REPO, "server/attention/system-notices.ts"));
const tracker = await import(join(REPO, "server/attention/tracker-sync.ts"));
const boot = await import(join(REPO, "server/attention/boot-reader.ts"));
const cardSync = await import(join(REPO, "server/attention/card-sync.ts"));
const { WAITING_KINDS } = await import(join(REPO, "shared/waiting-kind.ts"));
const { initDatabase } = await import(join(REPO, "scripts/lib/db/db.ts"));

let root: string;
let driver: ReturnType<typeof startDriver>;
let template: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "attention-parity-"));
  delete process.env.DATA_DIR;
  delete process.env.TOPICS_DATA_DIR;
  const db = initDatabase(REPO, join(root, "state"));
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  template = db.filename;
  driver = startDriver({ PATH: process.env.PATH, TZ: "UTC" });
});
afterAll(() => {
  store.resetAttentionStore();
  for (const [full, original] of stubbed) mock.module(full, () => original);
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const plain = (v: unknown): Json => JSON.parse(JSON.stringify(v ?? null));

async function ask(op: string, input: unknown): Promise<Json> {
  const answer = await driver.ask(`attention.${op}`, input);
  if ("err" in answer) throw new Error(answer.err);
  return answer.ok;
}

// ── The store script, on Bun ──

async function bunScript(script: Json, dbPath: string | null): Promise<Json> {
  const db = dbPath ? new Database(dbPath) : null;
  let now = START;
  const seed = script.seed ?? {};
  let unread: [string, number][] = [];
  const engaged = new Set<string>();
  world.log = [];
  world.recorded = new Set();
  world.sources = script.sources ?? {};
  const log = (...entry: Json[]) => world.log.push(plain(entry));
  const configure = () => store.configureAttentionStore({
    db: () => db,
    broadcast: (f: Json) => log("frame", f),
    now: () => now,
    unreadOf: (t: string) => unread.find(([k]) => k === t)?.[1] ?? 0,
    unreadTopics: () => new Set(unread.filter(([, n]) => n > 0).map(([k]) => k)),
    resetUnread: (t: string) => { log("resetUnread", t); unread = unread.filter(([k]) => k !== t); },
    recordRow: (input: Json) => {
      log("record", input);
      const key = input.dedupeKey ?? "";
      if (world.recorded.has(key)) return null;
      world.recorded.add(key);
      return { id: key, title: input.title };
    },
    markRowsSeen: (subject: string, before?: string | null) => { log("markSeen", subject, before ?? null); return 0; },
    sendPush: (p: Json) => log("push", p),
    describe: (s: string) => plain(seed.described?.[s] ?? null),
    graceMs: 40,
    engageDwellMs: 40,
    isServerTask: (s: string, id: string) => (seed.servers ?? []).some(([a, b]: string[]) => a === s && b === id),
    isSubagent: (s: string) => (seed.subagents ?? []).includes(s),
    engageSubagent: (s: string) => { log("engage", s); engaged.add(s); },
    subagentEngaged: (s: string) => engaged.has(s),
  }, { fresh: true });
  store.resetAttentionStore();
  configure();
  wire.configureAttentionWire({
    subjectForSessionKey: (k: string) => world.sources.sessions?.[k] ?? null,
    cardForSession: (k: string) => world.sources.cards?.[k] ?? null,
  });
  wire.wireHumanHolds();
  const ends = tracker.createTranscriptEnds();
  // The module keeps the open cycles across scripts: a prefix per script keeps them apart.
  const cycleKey = (k: string) => k;
  let reads = 0;
  external.configureExternalWaits({ read: () => { reads += 1; return new Map(); }, changed: () => {} });
  const reader = () => boot.attentionBootReader({
    db,
    getTopicById: (id: string) => world.sources.topics?.[id] ?? null,
    cliHasWork: (k: string) => listed("busy", k),
    commandOwesWake: (k: string) => listed("commands", k),
    subagentOwesWake: (k: string) => listed("subagents", k),
    dispatchedSubjects: () => world.sources.dispatched ?? [],
    decode: () => null,
  });

  const one = async (step: Json): Promise<unknown> => {
    const s = step.subject;
    switch (step.op) {
      case "turnStarted": return store.turnStarted(s, { ...(step.dispatched != null ? { dispatched: step.dispatched } : {}), ...(step.archived != null ? { archived: step.archived } : {}) });
      case "turnEnded": return store.turnEnded(s, step.end);
      case "background": return store.setBackgroundTasks(s, step.tasks);
      case "finish": return store.finishBackgroundTasks(s, step.ids, { late: !!step.late });
      case "changes": return store.applyTaskChanges(s, step.changes);
      case "hook": return tracker.hookTasks(s, step.payload, now);
      case "openHold": return store.openHold(s, step.source, step.hold);
      case "closeHold": return store.closeHold(s, step.source);
      case "setCard": return store.setCard(s, step.card ?? null);
      case "setClosed": return store.setClosed(s, step.flags);
      case "processEnded": return store.processEnded(s, step.end);
      case "seen": return store.markAttentionSeen(step.items, { guest: !!step.guest });
      case "unread": return store.noteUnreadChanged(step.topicId);
      case "setUnread": unread = [...unread.filter(([k]) => k !== step.topicId), [step.topicId, step.n]]; return null;
      case "focus": return store.setSocketFocus(step.socket, step.focus, { guest: !!step.guest });
      case "forget": return store.forgetSocket(step.socket);
      case "age": return store.ageFinishedSubjects(step.hours, now);
      case "get": return store.getAttention(s);
      case "init": return store.attentionInitFrame();
      case "lit": return [store.litSubjectCount(), store.pushBadgeCount()];
      case "list": return store.listAttentionSnapshots();
      case "externalSubjects": return store.subjectsWithExternalWaits();
      case "counting": return store.countingTasks(s);
      case "history": return store.recordHistoryRow(step.input);
      case "subjectNotice": return owner.recordSubjectNotice({ subject: s, title: step.title, body: step.body, dedupeKey: step.dedupeKey, lights: step.lights });
      case "systemNotice": return system.recordSystemNotice({ key: step.key, cycle: step.cycle, title: step.title, body: step.body });
      case "openCycle": return system.openSystemCycle(cycleKey(step.key), { title: step.title, body: step.body }, now);
      case "closeCycle": return system.closeSystemCycle(cycleKey(step.key), { title: step.title, body: step.body }, now);
      case "humanHold": world.hold!(step.event); return null;
      case "plan": return wire.planApprovalOpened(step.sessionKey, step.toolCallId, step.text);
      case "chatBackground": return wire.chatBackgroundChanged(step.sessionKey, step.tasks);
      case "pane": return wire.paneTombstoned(step.paneId);
      case "terminalClosed": return wire.terminalClosed(step.id);
      case "terminalActivity": return terminal.terminalActivity(step.id, step.session, step.busy, { getSession: () => (step.lastHookAt != null ? { lastHookAt: step.lastHookAt } : null) });
      case "terminalExited": return terminal.terminalExited(step.id, step.byPerson);
      case "sync": return tracker.syncAttention(s, step.prev, step.next, step.event ?? null, step.terminal, now);
      case "transcriptTurn": return tracker.transcriptTurnStarted(s, step.prev);
      case "read": return ends.read(s, step.line, now + (step.ago ?? 0), !!step.late);
      case "expire": return ends.expire(s, step.state, now);
      case "emptied": return ends.emptied(s, now);
      case "woke": return ends.woke(s);
      case "parked": return ends.parked(s);
      case "drained": return ends.drained(s, now);
      case "tick": await sleep(90); return null;
      case "cardMethod": {
        const service = cardSync.withCardAttention(db, { [step.method]: () => step.result, cardsByIds: (ids: string[]) => ids.map((id) => taskGet(id).task) } as never, () => false);
        (service as Json)[step.method](step.arg);
        return null;
      }
      case "externalRead": return Object.fromEntries(external.readExternalWaits(db, new Date(now), { isChecksRunning: (id: string) => listed("checking", id) }));
      case "externalFrame": { const before = reads; external.noteExternalWaitFrame(step.message); await sleep(260); return reads > before; }
      case "restart": store.resetAttentionStore(); configure(); store.recomposeAttentionOnBoot(reader()); return null;
      case "reconcile": store.recomposeAttentionOnBoot(reader()); return null;
      case "sources": world.sources = step.sources; return null;
      default: throw new Error(`unknown step ${step.op}`);
    }
  };

  const trace: Json[] = [];
  for (const step of script.steps) {
    now += step.advance ?? 1000;
    // Some of the TypeScript reads `Date.now()` instead of the store's clock.
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let result: Json;
    try { result = plain(await one(structuredClone(step))); } finally { clock.mockRestore(); }
    trace.push({ result, effects: world.log });
    world.log = [];
  }
  const table = db ? db.query("SELECT * FROM subject_attention ORDER BY subject").all() : [];
  store.resetAttentionStore();
  external.configureExternalWaits(null);
  db?.close();
  return { trace, table };
}

let serial = 0;
async function parity(script: Json, fill?: (db: Database) => void): Promise<Json> {
  const paths = ["bun", "rust"].map((side) => {
    const path = join(root, `${side}-${serial}.db`);
    copyFileSync(template, path);
    const db = new Database(path);
    db.run("PRAGMA foreign_keys = OFF");
    fill?.(db);
    db.close();
    return path;
  });
  serial += 1;
  const bun = await bunScript(script, script.memory ? null : paths[0]!);
  const rust = await ask("store", { ...script, db: script.memory ? undefined : paths[1] });
  expect(rust.trace.length).toBe(bun.trace.length);
  for (let i = 0; i < bun.trace.length; i++) expect({ i, step: script.steps[i], ...rust.trace[i] }).toEqual({ i, step: script.steps[i], ...bun.trace[i] });
  expect(rust.table).toEqual(bun.table);
  return bun;
}

/** Inserts with whatever other columns the schema requires filled by type. */
function insert(db: Database, table: string, row: Record<string, string | number | null>) {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
  const full: Record<string, string | number | null> = {};
  for (const c of columns) if (c.notnull && c.dflt_value === null && !(c.name in row)) full[c.name] = /INT|REAL/i.test(c.type) ? 0 : "x";
  Object.assign(full, row);
  const names = Object.keys(full);
  db.run("PRAGMA ignore_check_constraints = ON");
  db.run(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`, names.map((n) => full[n]!));
}

// ── Seeded random inputs ──

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)]!;
  const maybe = <T>(v: T, p = 0.5): T | undefined => (next() < p ? v : undefined);
  return { next, pick, maybe };
}
type R = ReturnType<typeof rng>;

const SUBJECTS = ["topic:a", "topic:b", "topic:child", "terminal:t", "task:c1", "job:j"];
const KINDS = ["bash", "agent", "monitor", "cron", "command", "wake", "subagent", "mail", "scheduled"];
const IDS = ["x", "y", "z", "call-1", "command", "subagent"];
const task = (r: R) => ({ kind: r.pick(KINDS), label: r.pick(["a", "b"]), startedAt: "2026-01-01T00:00:00.000Z", ...(r.next() < 0.2 ? { recurring: true } : {}) });
const tasks = (r: R) => Object.fromEntries(IDS.filter(() => r.next() < 0.25).map((id) => [id, task(r)]));
const bools = (r: R) => r.pick([true, false, undefined]);

function randomStep(r: R): Json {
  const subject = r.pick(SUBJECTS);
  const hold = () => ({ kind: r.pick(["question", "permission", "plan"]), id: r.pick(["h1", "h2", "permission:tool-9"]), ...(r.next() < 0.7 ? { text: r.pick(["why?", "other?", ""]) } : {}) });
  const changes = () => Array.from({ length: 1 + Math.floor(r.next() * 3) }, () => r.pick<Json>([
    { op: "add", id: r.pick(IDS), task: task(r), ...(r.next() < 0.3 ? { replaces: r.pick(IDS) } : {}) },
    { op: "remove", id: r.pick(IDS) }, { op: "remove-kind", kind: r.pick(KINDS) }, { op: "remove-one-shot-crons" }, { op: "clear" },
  ]));
  const make: Array<() => Json> = [
    () => ({ op: "turnStarted", subject, dispatched: r.maybe(r.next() < 0.5, 0.15), archived: r.maybe(r.next() < 0.5, 0.15) }),
    () => ({ op: "turnEnded", subject, end: { turnId: r.pick(["m1", "m2", "m3", ""]), outcome: r.pick(["done", "done", "error", null]), detail: r.maybe("why"), background: r.maybe(tasks(r), 0.3), resumes: r.maybe(true, 0.1) } }),
    () => ({ op: "background", subject, tasks: tasks(r) }),
    () => ({ op: "finish", subject, ids: IDS.filter(() => r.next() < 0.3), late: r.maybe(true, 0.3) }),
    () => ({ op: "changes", subject, changes: changes() }),
    () => ({ op: "openHold", subject, source: r.pick(["ask", "permission", "phase", "plan"]), hold: hold() }),
    () => ({ op: "closeHold", subject, source: r.pick(["ask", "permission", "phase", "plan"]) }),
    () => ({ op: "setCard", subject, card: r.next() < 0.3 ? null : { status: r.pick(["review", "parked"]), since: r.pick([null, "2026-01-01T00:00:00.000Z"]), detail: r.pick([null, "d"]), words: r.maybe({ name: "Card", projectId: "p1", question: null, isAsk: true, parkState: "failed" }) } }),
    () => ({ op: "setClosed", subject, flags: { archived: bools(r), deleted: bools(r), closed: bools(r) } }),
    () => ({ op: "processEnded", subject, end: { cause: r.pick(["cli-exit", "reaper", "restart", "session-end"]), byPerson: r.maybe(true, 0.2), resumes: r.maybe(true, 0.1), turnClosedByRoute: r.maybe(true, 0.2), commandsOwed: r.maybe(true, 0.3), subagentsOwed: r.maybe(true, 0.3) } }),
    () => ({ op: "seen", items: [{ subject, epoch: r.pick([0, 1, 2, 9, 1.5]), turnAt: r.pick([null, "2026-01-01T00:00:05.000Z", "2030-01-01T00:00:00.000Z"]) }, { subject: "" }], guest: r.maybe(true, 0.1) }),
    () => ({ op: "setUnread", topicId: r.pick(["a", "b"]), n: r.pick([0, 2]) }),
    () => ({ op: "unread", topicId: r.pick(["a", "b"]) }),
    () => ({ op: "focus", socket: r.pick(["s1", "s2"]), focus: r.next() < 0.2 ? null : { subject: r.pick([...SUBJECTS, null]), awake: r.next() < 0.8, chosen: r.next() < 0.5 } }),
    () => ({ op: "forget", socket: r.pick(["s1", "s2"]) }),
    () => ({ op: "age", hours: r.pick([0, 0.001, 1]) }),
    () => ({ op: r.pick(["get", "counting"]), subject }),
    () => ({ op: r.pick(["init", "lit", "list", "externalSubjects"]) }),
    () => ({ op: "tick" }),
    () => ({ op: "restart" }),
    () => ({ op: "reconcile" }),
  ];
  // Timers and restarts are rarer than the facts that drive them.
  const step = r.next() < 0.9 ? r.pick(make.slice(0, -3))() : r.pick(make.slice(-3))();
  return { ...plain(step), advance: r.pick([0, 0, 1, 1000, 3_600_000]) };
}

describe("the store, Rust against Bun", () => {
  const described = { "topic:a": { name: "Chat A" }, "topic:b": { name: "B", silenced: true }, "task:c1": { name: "Card", projectId: "p1" } };
  const sources = {
    topics: { a: { sessionKey: "sa" }, b: { sessionKey: "sb", archived: true }, child: { sessionKey: "sc" } },
    busy: ["sa"], commands: ["sc"], waits: { c1: "review" }, dispatched: ["topic:child"], plans: ["h2"],
  };

  test("a turn, a question, a card, tasks and a restart", async () => {
    const bun = await parity({
      seed: { described }, sources,
      steps: [
        { op: "turnStarted", subject: "topic:a" },
        { op: "openHold", subject: "topic:a", source: "permission", hold: { kind: "permission", id: "permission:tool-1", text: "Bash" } },
        { op: "closeHold", subject: "topic:a", source: "permission" },
        { op: "background", subject: "topic:a", tasks: { b1: { kind: "bash", label: "sleep", startedAt: "s" } } },
        { op: "turnEnded", subject: "topic:a", end: { turnId: "m1", outcome: "done", detail: "ok" } },
        { op: "finish", subject: "topic:a", ids: ["b1"] },
        { op: "tick" },
        { op: "setCard", subject: "task:c1", card: { status: "review", detail: "look" } },
        { op: "openHold", subject: "topic:b", source: "ask", hold: { kind: "question", id: "ask:1", text: "which?" } },
        { op: "openHold", subject: "topic:child", source: "plan", hold: { kind: "plan", id: "h2", text: "the plan" } },
        { op: "lit" }, { op: "init" },
        { op: "restart" },
        { op: "openHold", subject: "topic:b", source: "ask", hold: { kind: "question", id: "ask:2", text: "which?" } },
        { op: "seen", items: [{ subject: "topic:a", epoch: 2 }, { subject: "task:c1", epoch: 1 }] },
        { op: "setCard", subject: "task:c1", card: null },
        { op: "age", hours: 1, advance: 7_200_000 },
      ],
    });
    expect(bun.table.length).toBeGreaterThan(2);
  }, 30_000);

  test("a held database that is not there: the store lives in memory", async () => {
    await parity({ memory: true, steps: [{ op: "turnEnded", subject: "topic:a", end: { turnId: "m1", outcome: "done" } }, { op: "init" }, { op: "get", subject: "topic:none" }] });
  });

  test("a saved row from an older release says `background`, and unreadable JSON is empty", async () => {
    await parity({ steps: [{ op: "get", subject: "topic:old" }, { op: "init" }, { op: "reconcile" }, { op: "list" }] }, (db) => {
      insert(db, "subject_attention", { subject: "topic:old", state: "background", since: "2026-01-01T00:00:00.000Z", background: "{broken", last_turn: "[", updated_at: "u" });
      insert(db, "subject_attention", { subject: "terminal:gone", state: "working", since: "2026-01-01T00:00:00.000Z", background: JSON.stringify({ b: { kind: "bash", label: "x", startedAt: "s" } }), updated_at: "u" });
    });
  });

  test("more than twenty pieces of news at a start are one frame", async () => {
    const cards = Array.from({ length: 25 }, (_, i) => `k${i}`);
    await parity({ sources: { waits: Object.fromEntries(cards.map((id) => [id, "review"])) }, steps: [{ op: "restart" }, { op: "init" }] }, (db) => {
      for (const id of cards) insert(db, "tasks", { id, project_id: "p1", text: id, status: "review", updated_at: "2026-01-01T00:00:00.000Z", archived: 0 });
    });
  });

  test("notices, bridges, terminals and the tracker", async () => {
    const note = (id: string, extra = "<status>completed</status>") => `<task-notification><task-id>${id}</task-id><tool-use-id>call-${id}</tool-use-id>${extra}</task-notification>`;
    const line = (content: string, operation?: string) => JSON.stringify(operation ? { type: "queue-operation", operation, content } : { type: "user", message: { content } });
    const run = { phase: "running", claudeSessionId: "cs" };
    const rest = { phase: "awaiting-user", claudeSessionId: "cs", phaseUpdatedAt: START };
    await parity({
      sources: { sessions: { sa: "topic:a" }, cards: { sk: "c1" } },
      steps: [
        { op: "subjectNotice", subject: "job:j", title: "The job failed", dedupeKey: "d1" },
        { op: "subjectNotice", subject: "job:k", title: "paused", dedupeKey: "d2", lights: false },
        { op: "history", input: { kind: "system", title: "t", dedupeKey: "d2" } },
        { op: "openCycle", key: "swap", title: "frozen" }, { op: "closeCycle", key: "swap", title: "thawed", body: "b" },
        { op: "systemNotice", key: "gc", cycle: "1", title: "stuck" },
        { op: "humanHold", event: { sessionKey: "sa", phase: "held", source: "ask", id: "q1", text: "?" } },
        { op: "humanHold", event: { sessionKey: "sa", phase: "released", source: "ask" } },
        { op: "humanHold", event: { sessionKey: "sk", phase: "held", source: "permission", id: "permission:t1" } },
        { op: "humanHold", event: { sessionKey: "nobody", phase: "held", source: "ask" } },
        { op: "plan", sessionKey: "sa", toolCallId: "tc", text: "\n  first line  \nsecond" },
        { op: "chatBackground", sessionKey: "sa", tasks: { m: { kind: "monitor", label: "w", startedAt: "s" } } },
        { op: "pane", paneId: "terminal:t" }, { op: "pane", paneId: "other" }, { op: "terminalClosed", id: "t2" },
        { op: "terminalActivity", id: "u", session: { type: "claude-code" }, busy: true },
        { op: "terminalActivity", id: "u", session: { type: "claude-code" }, busy: false },
        { op: "terminalActivity", id: "v", session: { type: "claude-code", claudeSessionId: "cs" }, busy: true, lastHookAt: 5 },
        { op: "terminalActivity", id: "v", session: { type: "shell" }, busy: true },
        { op: "terminalExited", id: "u", byPerson: false },
        { op: "sync", subject: "terminal:w", prev: rest, next: run, event: "UserPromptSubmit", terminal: true },
        { op: "hook", subject: "terminal:w", payload: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { run_in_background: true, command: "make" }, tool_use_id: "call-b" } },
        { op: "hook", subject: "terminal:w", payload: { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { run_in_background: true, command: "make" }, tool_use_id: "call-b", tool_response: { backgroundTaskId: "b" } } },
        { op: "sync", subject: "terminal:w", prev: run, next: { phase: "awaiting-approval", pendingApproval: { kind: "tool", question: null, prompt: "run?", requestedAt: START } }, event: "PermissionRequest", terminal: true },
        { op: "sync", subject: "terminal:w", prev: run, next: rest, event: "Stop", terminal: true },
        { op: "read", subject: "terminal:w", line: line(note("b"), "enqueue") },
        { op: "drained", subject: "terminal:w" },
        { op: "expire", subject: "terminal:w", state: { phase: "running" }, advance: 120_000 },
        { op: "read", subject: "terminal:w", line: line(note("b"), "remove") },
        { op: "read", subject: "terminal:w", line: line(note("b")) },
        { op: "drained", subject: "terminal:w" }, { op: "parked", subject: "terminal:w" },
        { op: "emptied", subject: "terminal:w" }, { op: "drained", subject: "terminal:w" }, { op: "drained", subject: "terminal:w", advance: 6000 },
        { op: "woke", subject: "terminal:w" }, { op: "drained", subject: "terminal:w" },
        { op: "changes", subject: "terminal:x", changes: [{ op: "add", id: "n", task: { kind: "bash", label: "x", startedAt: "s" } }] },
        { op: "read", subject: "terminal:x", line: line(note("n"), "enqueue"), late: true },
        { op: "expire", subject: "terminal:x", state: rest, advance: 61_000 },
        { op: "transcriptTurn", subject: "terminal:w", prev: run }, { op: "transcriptTurn", subject: "terminal:w", prev: rest },
        { op: "sync", subject: "terminal:w", prev: run, next: rest, event: null, terminal: true },
        { op: "sync", subject: "terminal:w", prev: rest, next: run, event: null, terminal: true },
        { op: "sync", subject: "terminal:w", prev: run, next: rest, event: "SessionEnd", terminal: true },
        { op: "tick" }, { op: "init" },
      ],
    });
  }, 30_000);

  test("the card sync reads the row back, its descendants and a failing service", async () => {
    await parity({
      sources: { waits: { c1: "review", c2: "parked", c3: "review", c5: "waits", c6: "review", c7: "review", c8: "review" }, broken: ["c4"] },
      steps: [
        { op: "cardMethod", method: "update", arg: { taskId: "c1" }, result: null },
        { op: "cardMethod", method: "claim", arg: null, result: [{ id: "c2", status: "backlog" }, { intoTaskId: "c4" }] },
        { op: "cardMethod", method: "archive", arg: { taskIds: ["c1"] }, result: { task: { id: "c3", status: "x" }, children: [{ id: "c5", status: "todo" }] } },
        { op: "cardMethod", method: "update", arg: { taskId: "gone" }, result: null },
        { op: "cardMethod", method: "addComment", arg: { taskId: "c6" }, result: { id: "m1", taskId: "c6" } },
        { op: "cardMethod", method: "clearChecksCommit", arg: "c7", result: null },
        { op: "cardMethod", method: "clearStaleChecksRuns", arg: null, result: ["c8", "c4"] },
        { op: "init" },
      ],
    }, (db) => {
      insert(db, "tasks", { id: "c1", project_id: "p1", text: "one", status: "review", review_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", archived: 0 });
      insert(db, "tasks", { id: "c2", project_id: "p1", text: "two", status: "backlog", dispatch_state: "blocked", dispatch_error: "no", updated_at: "2026-01-02T00:00:00.000Z", archived: 0, parent_task_id: "c1" });
      insert(db, "tasks", { id: "c3", project_id: "p1", text: "", status: "review", updated_at: "2026-01-03T00:00:00.000Z", archived: 0, parent_task_id: "c2" });
      insert(db, "tasks", { id: "c4", project_id: "p1", text: "four", status: "review", updated_at: "u", archived: 0 });
      insert(db, "tasks", { id: "c5", project_id: "p1", text: "five", status: "todo", updated_at: "u", archived: 0 });
      for (const id of ["c6", "c7", "c8"]) insert(db, "tasks", { id, project_id: "p1", text: id, status: "review", updated_at: "u", archived: 0 });
    });
  });

  test("the external waits as the tables say them, and which frames ask for a reading", async () => {
    const card = { id: "c1", status: "todo", dispatchState: "waiting" };
    await parity({
      sources: { checking: ["k2"] },
      steps: [
        { op: "externalRead" },
        { op: "externalFrame", message: { type: "task:updated", task: card } },
        { op: "externalFrame", message: { type: "task:updated", task: { ...card, note: 1 } } },
        { op: "externalFrame", message: { type: "task:usage-live", task: card } },
        { op: "externalFrame", message: { type: "mail-wait:changed" } },
        { op: "externalFrame", message: { type: "local-wait:changed" } },
        { op: "externalFrame", message: { type: "task:deleted", task: card } },
        { op: "externalFrame", message: { type: "chat:x" } },
      ],
    }, (db) => {
      for (const [id, session] of [["t1", "sa"], ["t2", "sb"]]) insert(db, "topics", { id: id!, session_key: session! });
      insert(db, "tasks", { id: "k1", project_id: "p", status: "todo", dispatch_state: "waiting", wait_reason: "mail-wait:w1", wait_since: "s1", updated_at: "u", archived: 0, topic_id: "t1" });
      insert(db, "tasks", { id: "k2", project_id: "p", status: "review", checks_state: "running", checks_at: null, updated_at: "u2", archived: 0, assigned_topic_id: "t1" });
      insert(db, "tasks", { id: "k3", project_id: "p", status: "review", land_intent: "x", stage: "ci", updated_at: "u3", archived: 0, topic_id: "t2" });
      insert(db, "mail_waits", { id: "w1", owner_kind: "chat", owner_id: "sa", from_match: "a@example.com", status: "open", created_at: "c", expires_at: "2030-01-01T00:00:00.000Z" });
      insert(db, "mail_waits", { id: "w2", owner_kind: "card", owner_id: "k1", from_match: "b@example.com", status: "open", created_at: "c", expires_at: "2030-01-01T00:00:00.000Z" });
      for (const [id, kind, target] of [["f1", "file", "/tmp/results/out.json"], ["f2", "file", "/"], ["f3", "pid", "42"], ["f4", "launchd", "com.example.job"]]) {
        insert(db, "local_waits", { id: id!, session_key: "sb", kind: kind!, target: target!, state: "open", created_at: "c", expires_at: "2030-01-01T00:00:00.000Z" });
      }
      insert(db, "pr_waits", { id: "p1", session_key: "sb", pr_number: 7, state: "open", created_at: "c", expires_at: "2030-01-01T00:00:00.000Z" });
      for (const [id, schedule] of [["j1", '{"kind":"cron"}'], ["j2", "{bad"], ["j3", '{"kind":"at"}']]) {
        insert(db, "scheduled_jobs", { id: id!, name: id!, enabled: 1, awaiting_owner: 0, next_run_at: "2030-01-01T00:00:00.000Z", schedule_json: schedule!, action_json: '{"kind":"agent","chatMode":"keep"}', created_at: "c", deleted_at: null, shadow: 0 });
        insert(db, "scheduled_job_runs", { id: `r-${id}`, job_id: id!, status: "done", process_ref: "sa", created_at: "c" });
      }
    });
  }, 30_000);

  test("sub-agents stay quiet until a person engages them", async () => {
    await parity({
      seed: { subagents: ["topic:child"], servers: [["topic:child", "srv"]] },
      steps: [
        { op: "turnEnded", subject: "topic:child", end: { turnId: "m1", outcome: "done", background: { srv: { kind: "bash", label: "serve", startedAt: "s" } } } },
        { op: "focus", socket: "s", focus: { subject: "topic:child", awake: false, chosen: true } }, { op: "tick" },
        { op: "focus", socket: "s", focus: { subject: "topic:child", awake: true } }, { op: "tick" },
        { op: "get", subject: "topic:child" },
        { op: "seen", items: [{ subject: "topic:child", epoch: 0 }] },
      ],
    });
  });

  test("random scripts", async () => {
    for (let seed = 1; seed <= 250; seed++) {
      const r = rng(seed);
      const steps = Array.from({ length: 40 }, () => randomStep(r));
      // At most a few real sleeps per script.
      let ticks = 0;
      const kept = steps.filter((s) => s.op !== "tick" || (seed % 5 === 0 && ++ticks <= 2));
      await parity({ seed: { described, subagents: ["topic:child"], servers: [["topic:a", "z"]] }, sources, steps: kept, memory: seed % 7 === 0 && !kept.some((s) => s.op === "restart" || s.op === "reconcile") }, (db) => {
        insert(db, "tasks", { id: "c1", project_id: "p1", text: "Card", status: "review", updated_at: "2026-01-01T00:00:00.000Z", archived: 0 });
        insert(db, "terminal_sessions", { id: "t", status: seed % 2 ? "running" : "dormant" });
      });
    }
  }, 180_000);
});

describe("the pure pieces, Rust against Bun", () => {
  test("compose, aging and what a process's end leaves", async () => {
    const r = rng(7);
    for (let i = 0; i < 1500; i++) {
      const at = () => r.pick(["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);
      const input = plain({
        archived: r.maybe(true, 0.1), deleted: r.maybe(true, 0.05), closed: r.maybe(true, 0.05), dispatched: r.maybe(true, 0.1),
        holds: Object.fromEntries(["ask", "plan"].filter(() => r.next() < 0.2).map((s) => [s, { kind: r.pick(["question", "plan"]), id: s, text: r.pick([null, "t"]), since: at() }])),
        card: r.maybe({ status: r.pick(["review", "parked"]), since: at(), detail: r.pick([null, "d"]) }, 0.15),
        turnOpen: r.maybe(true, 0.15), backgroundGrace: r.maybe(true, 0.15), quiet: r.maybe(true, 0.2),
        lastTurn: r.maybe({ id: "m", outcome: r.pick(["done", "error"]), at: at(), detail: r.pick([null, "d"]) }, 0.7),
        seenAt: r.pick([null, at()]), background: r.maybe(tasks(r)),
      });
      expect(await ask("compose", input)).toEqual(plain(compose.composeAttention(input)));
      const end = { cause: r.pick(["restart", "reaper"]), commandsOwed: r.maybe(true), subagentsOwed: r.maybe(true) };
      const map = tasks(r);
      const survivors = processEnd.survivorsOfProcessEnd(map, end);
      expect(await ask("processEnd", { background: map, end })).toEqual(plain({ survivors, lost: processEnd.lostWithProcess(map, survivors, end) }));
    }
    const rows = [
      { state: "finished", lit: true, since: "2026-01-01T00:00:00.000Z" }, { state: "finished", lit: false, since: "2026-01-01T00:00:00.000Z" },
      { state: "finished", lit: true, since: "not a date" }, { state: "needs-you", lit: true, since: "2026-01-01T00:00:00.000Z" },
    ];
    for (const hours of [0, -1, 1, 1e9]) expect(await ask("aged", { rows, now: START + 7_200_000, hours })).toEqual(aging.agedFinished(rows as never, START + 7_200_000, hours));
  }, 60_000);

  test("hooks, transcript lines and the folded maps, broken inputs included", async () => {
    const r = rng(11);
    const at = "2026-01-01T00:00:00.000Z";
    for (let i = 0; i < 2000; i++) {
      const hook = plain({
        hook_event_name: r.pick(["SessionStart", "SessionEnd", "MonitorArmed", "MonitorClosed", "PreToolUse", "PostToolUse", "PreToolUse", "PostToolUse", "Stop", undefined]),
        tool_name: r.pick(["Bash", "Agent", "Task", "Monitor", "Workflow", "CronCreate", "CronDelete", "Read", undefined]),
        tool_use_id: r.pick(["call-1", "", undefined]),
        tool_input: r.pick([undefined, null, "text", 4, { run_in_background: true, command: "  make  " }, { run_in_background: "true" }, { description: "  ", name: "n" }, { prompt: "p".repeat(100), recurring: false }, { cron: "* * * * *", id: " c9 " }, { run_in_background: true, prompt: "😀".repeat(50) }]),
        tool_response: r.pick([undefined, null, "Workflow started. Task ID: wf_1-a.", { backgroundTaskId: "b1" }, { agentId: " a1 " }, { taskId: "t1" }, { id: "cr1", recurring: true, humanSchedule: "daily" }, { id: "cr2", durable: true }, { id: "cr3", recurring: false }, { content: "Task ID:  zz" }, { content: [{ text: "x" }, null, { text: "Task ID: q" }] }, { result: "Task ID: res" }, {}]),
      });
      expect(await ask("hook", { hook, at })).toEqual(plain(background.taskChangesOfHook(hook, at)));
    }
    const body = (extra: string) => `<task-notification>\n<task-id> t1 </task-id>\n${extra}\n</task-notification>`;
    const bodies = [
      body("<status>completed</status>"), body("<event>line</event>"), body("<event>[Monitor expired after 1h]</event>"), body("<event>[Monitor stoppedX]</event>"),
      body('<event>x</event><summary>Monitor "w" stream ended</summary>'), body(""), body("<status></status><event>x</event>"),
      `${body("<status>x</status>")} and ${body("<tool-use-id>c2</tool-use-id>")}`, "<task-notification><task-id></task-id></task-notification>", "no notice", "<task-notification>open",
    ];
    for (const content of bodies) {
      for (const shape of [
        { type: "user", message: { content } }, { type: "user", message: { content: [{ type: "text", text: content }] } },
        { type: "queue-operation", operation: "enqueue", content }, { type: "queue-operation", operation: "remove", content },
        { type: "queue-operation", operation: "other", content }, { type: "assistant", message: { content } },
      ]) {
        const line = JSON.stringify(shape);
        expect(await ask("transcript", { line })).toEqual({ finished: background.finishedTasksOfTranscriptLine(line), queued: background.queuedTasksOfTranscriptLine(line) });
      }
    }
    for (const line of ["", "{", "null", "3", '"<task-notification>"']) expect(await ask("transcript", { line })).toEqual({ finished: [], queued: [] });
    for (let i = 0; i < 300; i++) {
      const map = tasks(r);
      const owed = r.pick(["running", "wake-queued", "none"]);
      expect(await ask("fold", { tasks: map, owed, at })).toEqual(plain([background.withCommandTask(map, owed as never, at), background.withSubagentTask(map, owed as never, at)]));
    }
  }, 60_000);

  test("the external composers and the needs-you list", async () => {
    const r = rng(13);
    const iso = () => r.pick([null, "2025-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z", "junk"]);
    for (let i = 0; i < 800; i++) {
      const card = { id: "c", status: r.pick(["todo", "review", "done", "backlog"]), dispatchState: r.pick([null, "waiting"]), waitReason: r.pick([null, "  ", "CI", "mail-wait:1"]), checksState: r.pick([null, "running"]), checksLive: r.next() < 0.5, landIntent: r.pick([null, "", "land"]), stage: r.pick([null, "ci"]), landingState: r.pick([null, "landed"]), since: "s" };
      const job = { id: "j", name: "n", enabled: r.next() < 0.5, awaitingOwner: r.next() < 0.3, nextRunAt: iso(), running: r.next() < 0.3, scheduleKind: r.pick(["at", "cron"]), createdAt: "c" };
      const a = tasks(r), b = r.next() < 0.3 ? a : tasks(r);
      expect(await ask("externalPure", { card, job, now: START, tasks: a, external: b })).toEqual(plain({
        card: external.cardWaitTask(card), job: external.scheduledJobTask(job, new Date(START)), fold: external.withExternalWaits(a, b), same: external.sameExternalWaits(a, b),
      }));

      const ids = () => r.pick(["1", "2", "3"]);
      const asks = (id: string, question: string, taskId?: string) => plain({ id, topicId: "t", taskId, question, class: r.pick([undefined, "visual"]), options: r.pick([[], [{ label: "A" }, { label: "B", recommended: true }]]), createdAt: "2026-12-29T10:00:00.000Z" }) as OpenQuestion;
      const questions = r.pick([[], [asks("q3", "From a chat?"), asks("q4", "Of a card?", "9")]]);
      const cards = Array.from({ length: Math.floor(r.next() * 4) }, () => plain({ id: ids(), text: "card", waitOnPerson: r.pick([null, { reason: "question", detail: "Ask one?" }, { reason: "question", detail: "Stopped on this?" }, { reason: "review" }, { reason: "parked" }, { reason: "machine" }]), humanAskClass: r.pick([undefined, "money"]), since: iso(), openQuestions: r.pick([undefined, [asks("q1", "Ask one?")], [asks("q1", "Ask one?"), asks("q2", "Ask two?")]]) }));
      const entries = Array.from({ length: Math.floor(r.next() * 4) }, () => plain({ id: ids(), tipo: r.pick([...WAITING_KINDS, "other"]), title: "entry", link: null, at: r.pick([1, 2]), due: r.maybe(r.pick([5, 9])), taskId: r.maybe(ids()), recommended: r.maybe("yes") }));
      const snapshots = Array.from({ length: Math.floor(r.next() * 3) }, () => ({ subject: r.pick(["topic:1", "terminal:2", "task:1"]), state: r.pick(["needs-you", "working"]), detail: r.pick([null, "d"]), since: iso() ?? "" }));
      const names: Record<string, string> = { "topic:1": "One" };
      expect(await ask("needsYou", { cards, entries, snapshots, questions, names })).toEqual(plain(needsYou.collectNeedsYou({ cards, entries, questions, snapshots: snapshots as never, nameOf: (s: string) => names[s] ?? null })));
    }
  }, 60_000);
});

describe("the waiting inbox, Rust against Bun", () => {
  test("opening, closing, snoozing, cards, the hub's list and the saved file", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      const cards = { "card-01": { status: "review", waits: true }, "card-02": { status: "done", waits: true }, "card-03": { status: "review", waits: false } };
      const item = () => plain({
        tipo: r.pick([...WAITING_KINDS, ...WAITING_KINDS, "x", undefined]), title: r.pick(["Pay", "  pay ", "Ship it", "", "   ", 4, "t".repeat(250)]), why: r.pick([undefined, "because", "w".repeat(1600)]),
        link: r.pick([undefined, "", "https://example.com", "#task=card-01", "#task=card-02", "ftp://x", "claude://s"]), from: r.pick([undefined, "bot", "other"]),
        due: r.pick([undefined, null, "", "2026-02-01T00:00:00Z", 1_800_000_000_000, "soon"]), key: r.pick([undefined, "k1", "access", "login-x", "accessory"]),
        taskId: r.maybe(r.pick(["card-01", "card-03", "  "]), 0.3), recommended: r.maybe("yes", 0.3), ttl: r.pick([undefined, 5000, "7000", -1, "no"]),
      });
      let lastId = 0;
      const steps = Array.from({ length: 30 }, () => {
        const id = `id${1 + Math.floor(r.next() * Math.max(lastId, 1))}`;
        return plain(r.pick<() => Json>([
          () => { lastId++; return { op: "open", input: { ...item(), tipo: "spesa", title: r.pick(["Pay", "Ship it"]), due: r.pick([undefined, "2026-02-01T00:00:00Z", 1_800_000_000_000]) }, hubId: r.maybe(r.pick(["h1", "h2"]), 0.3) }; },
          () => ({ op: "validate", input: item() }),
          () => ({ op: "close", id, until: r.pick([undefined, "2026-01-01T00:01:00.000Z", "junk"]) }),
          () => ({ op: "list" }), () => ({ op: "hubIds", id }), () => ({ op: "sync" }),
          () => { lastId += 2; return { op: "ingest", items: [{ ...item(), id: r.pick(["h1", "h2"]), at: r.maybe(START - 10) }, r.pick([null, { id: 3 }, { ...item(), id: "h3" }])] }; },
        ])());
      }).map((s) => ({ ...s, advance: r.pick([0, 1000, 60_000]) }));
      const files = ["bun", "rust"].map((side) => join(root, `waiting-${side}-${seed}.json`));
      let now = START;
      let n = 0;
      const ids = spyOn(crypto, "randomBytes").mockImplementation((() => ({ toString: () => `id${++n}` })) as never);
      const box = waiting.createWaitingStore({ file: files[0], now: () => now, cardOf: (id: string) => (cards as Record<string, { status: string; waits: boolean }>)[id] ?? null });
      const results = steps.map((s: Json) => {
        now += s.advance;
        switch (s.op) {
          case "validate": return waiting.validateWaitingOpen(s.input);
          case "open": return box.open(s.input, { hubId: s.hubId });
          case "close": return box.close(s.id, { until: s.until });
          case "list": return box.list();
          case "hubIds": return box.hubIdsOf(s.id);
          case "sync": return box.syncCards();
          default: return box.ingestHubItems(s.items);
        }
      });
      ids.mockRestore();
      const read = () => { try { return readFileSync(files[0]!, "utf8"); } catch { return null; } };
      const rust = await ask("waiting", { kinds: WAITING_KINDS, cards, file: files[1], steps });
      expect({ seed, results: rust.results }).toEqual({ seed, results: plain(results) });
      expect(rust.file && JSON.parse(rust.file)).toEqual(read() && JSON.parse(read()!));
    }
  }, 60_000);
});
