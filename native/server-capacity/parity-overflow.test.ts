/**
 * `native/server-capacity/src/overflow` against the Bun functions it translates,
 * called side by side on the same input. The rules of other slices are answered
 * by Bun on both sides (`driver-overflow.ts`).
 *
 *   cargo build --release --bin parity-overflow --manifest-path native/server-capacity/Cargo.toml
 *   bun test ./native/server-capacity/parity-overflow.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import IT from "../../client/src/lib/i18n-it";
import { interpolate } from "../../client/src/lib/i18n";
import { TASKS_DDL } from "../../server/db/test-schema";
import { checkDispatchMachine } from "../../server/services/board-dispatch-machine";
import * as bun from "../../server/services/dispatch-overflow";
import { dispatchTopicBinding, resolveDispatchTopicIdentity } from "../../server/services/dispatch-topic-identity";
import { dispatchTopicIsLive } from "../../server/services/dispatch-topic-live";
import { readQueueCards } from "../../server/services/tasks/queue-cards";
import * as queue from "../../shared/board-queue-reason";
import { queueReasonText } from "../../shared/queue-reason-text";
import { DEFAULT_WORKTREE_DISK_FLOOR_GB } from "../../shared/worktree-settings";
import { startOverflowDriver, thrown } from "./driver-overflow";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const NOW = 1_800_000_000_000;
const ISO_NOW = "2026-08-12T10:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "parity-overflow-"));
let driver: ReturnType<typeof startOverflowDriver>;

beforeAll(() => { driver = startOverflowDriver(DEFAULT_WORKTREE_DISK_FLOOR_GB, "UTC"); });
afterAll(() => {
  setSystemTime();
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** The wire form of a Bun answer: no `undefined`. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

/** The same draws at every run: a red names an input that comes back. */
let seed = 20261224;
const random = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) / 2 ** 24;
};
const one = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
const some = <T>(of: readonly T[]): T[] => of.filter(() => random() < 0.5);
/** Drops the fields that came out undefined, as a row read from JSON would. */
const tidy = <T extends object>(value: T): T => JSON.parse(JSON.stringify(value));

/** Runs every input on both sides and says which one differs. */
async function same(call: string, inputs: readonly unknown[], expected: (input: never) => unknown) {
  const got = await Promise.all(inputs.map((input) => driver.call(call, input)));
  for (const [i, input] of inputs.entries()) {
    const want = plain(await expected(input as never));
    if (!Bun.deepEquals(got[i], want)) expect({ input, answer: got[i] }).toEqual({ input, answer: want });
  }
  expect(got.length).toBeGreaterThan(0);
}

const MODELS = [null, "", "auto", "opus", " Sonnet ", "claude-opus-5", "CLAUDE-OPUS-5", "claude-code:auto", "claude-code:claude-sonnet-5", "jcode:claude-opus-5",
  "codex", "gpt-5.5", "codex:gpt-5.5", "muse:x", "topics:claude-opus-5", "openai:o5", "free:auto", "claude-code : opus", "a:b:claude-x", ":", "\ufeffhaiku\u0085"];
const REQUIRES = [undefined, null, [], ["os:linux"], ["os:macos", "tool:git"], ["tool:browser"], ["secret:KEY", "os:windows"]];
const CAPS = [undefined, { os: "linux", tools: ["git"], secrets: [] }, { os: "windows", tools: [], secrets: ["KEY"] }, { os: "macos", tools: ["git"], secrets: [] }, { os: null, tools: [], secrets: [] }];

const machineOf = (id: string) => tidy({
  id, name: `m ${id}`, kind: one(["node", "node", "cloud"]), online: random() < 0.75, wakeable: one([undefined, true, false]), refused: one([undefined, undefined, true]),
  resourceReport: one([undefined, true, true]), slots: one([undefined, 0, 1, 3, 8, 60]), models: one([undefined, [], ["claude-opus-5"], ["Claude-Sonnet-5"]]),
  runtimes: one([undefined, ["claude-code"], ["Codex", "jcode"], ["muse"]]), freeMemoryMb: one([undefined, 100, 4096, 4546, 8192, 8191.5, 20_000, 65_536]),
  freeDiskGb: one([undefined, undefined, 5, 11.99, 12, 200]), cpuBusyPercent: one([undefined, 20, 74]), cpuClosed: one([undefined, false, false, true]),
  resourcesAtMs: one([undefined, NOW, NOW - 60_000, NOW - 60_001]), sentSinceReading: one([undefined, 0, 1, 2, 5]), capabilities: one(CAPS),
  lastHeartbeatMs: one([undefined, NOW - 900_000, NOW - 900_001]),
});
const IDS = ["a", "b", "zz", "\u{1f600}", "\uffee"];
const choiceOf = () => ({
  machines: some(IDS).map(machineOf), load: Object.fromEntries(some(IDS).map((id) => [id, one([1, 2, 3, 7, 49])])), wakeBlocked: one([null, [], ["a"], ["b", "zz"]]), due: some(IDS),
  cloudCredit: random() < 0.8, cloudPaced: random() < 0.2, cloudFirst: random() < 0.4, githubOrigin: random() < 0.8, model: one(MODELS), requires: one(REQUIRES) ?? null,
  cardMb: one([null, 150, 4096, 9000, 0]), pinned: one(IDS), now: NOW,
});
type Choice = ReturnType<typeof choiceOf>;
const optsOf = (c: Choice) => {
  const blocked = c.wakeBlocked;
  return { ...c, load: (id: string) => c.load[id] ?? 0, wakeBlocked: blocked ? (id: string) => (blocked as string[]).includes(id) : undefined, cardMb: c.cardMb ?? undefined, due: (id: string) => c.due.includes(id) };
};

describe("machines", () => {
  test("constants", async () => {
    await same("constants", [null], () => [
      [bun.OVERFLOW_SLOTS.cloud, bun.OVERFLOW_SLOTS.node], bun.OVERFLOW_MAX_PER_ROUND,
      [bun.NODE_CARD_PRICE_MB, bun.NODE_CPU_CLOSE_PERCENT, bun.NODE_CPU_REOPEN_PERCENT, bun.NODE_STEP_PER_READING, bun.NODE_READING_MAX_AGE_MS, bun.NODE_SAFETY_CEILING],
      bun.MODEL_SKIP_MS, bun.MACHINE_MUTE_MS, queue.NODE_UNREACHABLE_ERROR, queue.WAITING_MEMORY_REASON, queue.PROJECT_PAUSED_REASON, queue.QUEUE_REASON_UNKNOWN,
    ]);
  });

  test("seats, forbidden, mute, missing model and requirements, and the four choices", async () => {
    setSystemTime(new Date(NOW));
    const choices = Array.from({ length: 2500 }, choiceOf);
    const list = (c: Choice) => c.machines as unknown as bun.OverflowMachine[];
    await same("seats", choices, (c: Choice) => list(c).map((m) => [
      bun.effectiveSlots(m, c.load[m.id] ?? 0, NOW, c.cardMb ?? undefined), bun.machineForbidden(m, optsOf(c).wakeBlocked), bun.machineMute(m, NOW),
      bun.machineLacksModel(m, c.model), bun.machineFitsRequires(m, c.requires),
    ]));
    let chosen = 0;
    await same("pick", choices, (c: Choice) => {
      const id = bun.pickOverflowMachine(list(c), optsOf(c))?.id;
      if (id) chosen++;
      return id;
    });
    expect(chosen).toBeGreaterThan(300);
    await same("wake", choices, (c: Choice) => bun.pickNodeToWake(list(c), optsOf(c))?.id);
    await same("reassign", choices, (c: Choice) => bun.pickReassignTarget(list(c), c.pinned, optsOf(c))?.id);
    setSystemTime();
  });

  test("the sent ledger", async () => {
    const reading = (at?: number) => ({ ...machineOf("pc"), kind: "node", resourceReport: true, cpuClosed: false, cpuBusyPercent: 1, resourcesAtMs: at, sentSinceReading: undefined });
    const machines = [reading(NOW), reading(NOW), reading(NOW), reading(NOW - 1), reading(NOW), reading(), { ...machineOf("c"), kind: "cloud" }].map(tidy);
    await same("ledger", [{ machines, now: NOW }], ({ machines }: { machines: bun.OverflowMachine[] }) => {
      const ledger = bun.createSentLedger();
      return machines.map((m) => {
        const seen = ledger.withSent(m);
        ledger.noteSent(m);
        return [seen, bun.effectiveSlots(seen, 0, NOW)];
      });
    });
  });

  test("the rows of the store", async () => {
    const row = () => ({
      id: one(IDS), name: "N", baseUrl: one([null, "", "claude-cloud://", "https://n.local"]), status: one(["online", "offline"]), slots: one([null, 0, 6]), resourceReport: one([null, true, false]),
      models: one([null, [], ["m"]]), runtimes: one([null, ["codex"]]), freeMemoryMb: one([null, 0, 9000]), freeDiskGb: one([null, 5, 12, 40.5]), cpuBusyPercent: one([null, 0, 70]),
      cpuClosed: one([null, true, false]), resourcesAtMs: one([null, NOW]), capabilities: one(CAPS) ?? null, platform: one([null, "darwin", "win32", "linux", "plan9"]),
      lastHeartbeatAt: one([null, "", "soon", ISO_NOW, "2026-08-12T10:00:00+02:00", "2026-08-12 10:00:00"]),
    });
    const inputs = Array.from({ length: 400 }, () => ({ rows: [row(), row(), row()], cloudEnabled: random() < 0.8, environmentOk: one([null, true, false]), wakeable: random() < 0.5, cloudSlots: one([null, 0, 20]) }));
    await same("wire", inputs, (input: (typeof inputs)[number]) => bun.overflowMachinesFrom({ ...input, isCloud: (url: string) => url.startsWith("claude-cloud:") } as never));
  });

  test("cloud models, refusals, CPU gate, GitHub origin, live topic, notes", async () => {
    await same("cloudRuns", MODELS, (m: string | null) => bun.cloudRunsModel(m));
    await same("unavailable", [null, "", "no CODING agent is available for model x", "selected coding runtime A B cannot run model", "selected coding runtime\u2028 cannot run model",
      "Codex is unavailable. Connect it in Settings before starting the task", "is unavailable", "No coding agent iſ available for model"], (t: string | null) => bun.isModelUnavailable(t));
    await same("cpuGate", [49, 50, 59, 60, 61].flatMap((busy) => [[busy, true], [busy, false]]), ([busy, was]: [number, boolean]) => bun.cpuGateClosed(busy, was));
    const origins = [null, "", "git@github.com:a/b.git"].flatMap((origin) => [{ origin, slug: "a/b" }, { origin, slug: "" }, { origin, slug: null }, { origin, slug: "a/b", fails: true }]);
    await same("github", origins, (c: { origin: string | null; slug: string | null; fails?: boolean }) =>
      bun.githubOriginFrom(c.origin, async () => { if (c.fails) throw new Error("offline"); return c.slug; }));
    await same("live", [null, true, false], (archived: boolean | null) => dispatchTopicIsLive(archived === null ? null : { archived }));
    await same("notes", [["PC", "Mac mini", 15], ["PC", null, 0.5], ["", "", null]], ([from, to, minutes]: [string, string | null, number | null]) =>
      [bun.pinBoundNote(from, to ?? ""), bun.overflowNoteImmediate(from), bun.reassignNote(from, to), bun.reassignNote(from, to, minutes ?? undefined), bun.verdictHoldNote()]);
  });

  test("where a board may point, with a real git", async () => {
    const [withOrigin, without] = ["with", "without"].map((name) => join(root, name)) as [string, string];
    for (const dir of [withOrigin, without]) {
      mkdirSync(dir);
      expect(spawnSync("git", ["init", "-q", dir], { env: gitEnv() }).status).toBe(0);
    }
    expect(spawnSync("git", ["-C", withOrigin, "remote", "add", "origin", "git@example.com:a/b.git"], { env: gitEnv() }).status).toBe(0);
    const rows: Record<string, { id: string; name: string; baseUrl: string | null }> = {
      mac: { id: "mac", name: "Mac", baseUrl: null }, pc: { id: "pc", name: "PC", baseUrl: "http://pc" }, bare: { id: "bare", name: "Bare \"x\"", baseUrl: null },
    };
    const inputs = ["mac", "pc", "bare", "gone"].flatMap((id) => [withOrigin, without, join(root, "missing"), null, ""].map((path) => ({ rows, id, path })));
    await same("board", inputs, ({ id, path }: { id: string; path: string | null }) =>
      checkDispatchMachine({ machines: { get: (m: string) => rows[m] ?? null, upsertLocal: () => rows.mac } as never, machineId: id, projectPath: path }));
  });
});

// The words of the Bun tests, and neighbours on each side of every rule.
const WORDS = [
  "", "Daily report", "giro su Mac della card phone_test", "serve macOS per il simulatore", "This needs a Mac", "SOLO  SU\u00a0MAC: prova la firma", "macOS-only step: run xcodebuild", "Round on the Mac", // allow-italian: the words a card is written with
  "works on Linux and Windows too", "how macOS and Linux differ", "Add a mac address field", "needs a Machine", "need\u017f a Mac", "richiede un Mac", "only for the mac", "simctl_x", // allow-italian: the words a card is written with
  "the test attached to dc2c9a57.", "applica la patch e il test allegati a dc2c9a57", "see card dc2c9a57 for context", // allow-italian: the words a card is written with
  "touch ~/.config/tool), then", "see `~/notes` and serve macOS", "x~/no", "(/Users/x/Projects/alpha/a.ts)", "/Users/x/Projects/alphabet", "~/Projects/alpha.", "'~/Projects/alpha' ~/other", // allow-italian: the words a card is written with
  "/Users/x/Projects/alpha/Users/x/Projects/alpha ~/z", "plist in LaunchAgents/a.plist", "launchctl list", "launchds", "com.jarvis.x", "éreliability.py", "channels.sqlite-wal", "\u3000~/tab",
  "Screenshot per visual-proof", "screen shots", "prova visiva", "misura prima/dopo", "schermate prima / dopo", "prima e il dopo, con foto", "before and after\nphotos", "before/after at 390px", // allow-italian: the words a card is written with
  "a 1440 poi 375", "at 1440\u2028375", "FOTO PRIMA", "images before", "screens beforehand", `photo${" ".repeat(40)}before/after`, `photo${" ".repeat(41)}before/after`, // allow-italian: the words a card is written with
  `photo ${"\u{1f600}".repeat(19)} before/after`, `photo ${"\u{1f600}".repeat(20)} before/after`, "gh pr view", "high run", "x-gh run", "égh api", "GitHub Actions", "gh runner", "ci-queue-report",
  "measure on the PC WINDOWS box", "İstanbul", "Σίσυφος ΣΑΣ",
];

test("what the words of a card say", async () => {
  const cards = Array.from({ length: 6000 }, (_, i) => ({
    card: tidy({
      machineId: one([null, null, "mac", "pc"]), stayLocal: one([undefined, undefined, undefined, false, true]), delegated: one([undefined, undefined, undefined, true]), agentId: one([undefined, null, null, "", "reporter"]),
      claudeTaskId: one([undefined, null, "other", "node-run:1"]), deliveryUncommittedFiles: one([undefined, null, 0, 0, 2]), priorUncommittedFiles: one([undefined, null, 0, 0, 2]),
      planFirst: one([undefined, false, false, true]), text: i < WORDS.length ? WORDS[i] : one([undefined, null, ...WORDS]), description: one([undefined, null, null, ...WORDS]), bar: one([undefined, null, null, ...WORDS]),
      requires: one([undefined, ...REQUIRES]),
    }),
    board: one([{}, {}, { dispatchOverflow: true, dispatchStayLocal: false }, { dispatchOverflow: false }, { dispatchStayLocal: true }]), local: one([null, "mac", "mac"]),
    root: one([null, "", "/", "/Users/x/Projects/alpha", "/Users/x/Projects/alpha//"]), home: one([null, "", "/Users/x", "/Users/x/", "/Users/x/Pro"]), covers: one([null, true, false]),
    pinned: one(["PC", "PC Windows", "  pc windows ", "\u{1f600}x", "Box"]), others: [{ id: "n", name: "n", kind: "node", online: true, capabilities: one(CAPS) }],
  }));
  let eligible = 0;
  await same("card", cards, (c: (typeof cards)[number]) => {
    const card = c.card as never, repo = { root: c.root, home: c.home };
    const matched = bun.macOnlyMatch(card, repo);
    const may = bun.overflowEligible(card, c.board, c.local, repo, c.covers === null ? undefined : { covers: () => c.covers! });
    if (may) eligible++;
    return {
      note: matched === null ? null : bun.textHoldNote(matched), matched, names: bun.namesMacOnlyPaths(card, repo), requires: bun.effectiveRequires(card), bridge: bun.needsMacBridge(card, repo), eligible: may,
      pin: bun.pinBoundReason(card, { name: c.pinned }, c.others as never),
    };
  });
  expect(eligible).toBeGreaterThan(100);
});

test("who a dispatched topic is, and its binding", async () => {
  const entry = (name: string, status: string, models: string[]) => ({ name, label: name, status, models, requirements: [], capabilities: ["coding-tasks"] });
  const fleet = (topics: string, codex: string, defaultProvider: string) => ({
    providers: [entry("topics", topics, topics === "ready" ? ["claude-opus-5"] : []), entry("claude-code", "ready", ["claude-opus-5", "claude-sonnet-5"]), entry("codex", codex, ["gpt-5.5"])], defaultProvider,
  });
  const snapshots = [null, fleet("ready", "ready", "claude-code"), fleet("ready", "ready", "codex"), fleet("loading", "loading", "codex"), fleet("error", "error", "topics"), { providers: [], defaultProvider: "claude-code" }];
  const requests = snapshots.flatMap((snapshot) => MODELS.flatMap((model) => [undefined, "", "claude-code", "codex", "topics", "openai"].flatMap((provider) =>
    [null, true, false].map((topicsRouting) => ({ snapshot, request: tidy({ provider, model, topicsRouting, createdAt: one([undefined, "2026-09-15T00:00:00Z", "2026-09-22T18:00:00Z", "soon"]) }) })))));
  let refusals = 0;
  await same("identity", requests, ({ snapshot, request }: { snapshot: never; request: never }) => {
    try { return resolveDispatchTopicIdentity(request, snapshot); } catch (error) { refusals++; return thrown(error); }
  });
  expect(refusals).toBeGreaterThan(50);
  expect(refusals).toBeLessThan(requests.length - 50);

  const topics = snapshots.flatMap((snapshot) => [null, "claude-opus-5", "claude-sonnet-5", "gpt-5.5"].flatMap((model) => [null, "", "codex", "claude-code"].flatMap((provider) =>
    [null, true, false].flatMap((topicsRouting) => [null, "codex", "claude-code", "topics"].map((fallback) => ({ snapshot, topic: { model, provider, topicsRouting }, default: fallback }))))));
  await same("binding", topics, (c: { snapshot: never; topic: never; default: string | null }) => {
    const { model, provider, topicsRouting } = dispatchTopicBinding(c.topic, c.default, c.snapshot);
    return { model: model ?? null, provider: provider ?? null, topicsRouting: topicsRouting ?? null };
  });
});

test("the narrow read of the queue", async () => {
  const path = join(root, "queue.db");
  const db = new Database(path);
  db.run(TASKS_DDL);
  for (let i = 0; i < 60; i++) {
    const id = `t${i}`;
    db.query("INSERT INTO tasks (id, project_id, text, status, priority, created_at, updated_at) VALUES (?, 'p', ?, ?, ?, 'c', ?)")
      .run(id, one(WORDS), one(["todo", "todo", "in_progress", "backlog", "review", "done"]), one([0, 2, 4]), `2026-08-${10 + i}`);
    for (const [column, values] of Object.entries({
      model: [null, "opus"], topics_routing: [null, 0, 1], dispatch_state: [null, "queued"], dispatch_error: [null, "x"], dispatch_attempts: [0, 3],
      dispatch_deferred_until: [null, ISO_NOW], dispatch_weight: [null, "light", "heavy", "HEAVY", 7], reuse_blocker_context: [0, 1], archived: [0, 0, 1],
    })) db.query(`UPDATE tasks SET ${column} = ? WHERE id = ?`).run(one(values as (string | number | null)[]), id);
  }
  const asked = [[], ["t1"], ["gone", "t3", "t2", "t3"], Array.from({ length: 60 }, (_, i) => `t${i}`), ["\u{1f600}\"'"]].map((ids) => ({ db: path, ids }));
  await same("queueCards", asked, ({ ids }: { ids: string[] }) => readQueueCards(db, ids));
  db.run("DROP TABLE tasks");
  expect(() => readQueueCards(db, ["t1"])).toThrow("no such table: tasks");
  // Not `expect().rejects`: on Windows Bun waits for it without reading the driver.
  const refusal = await driver.call("queueCards", { db: path, ids: ["t1"] }).then(() => "", (error: Error) => error.message);
  expect(refusal).toContain("no such table: tasks");
  db.close();
});

// Windows reads `TZ` in another grammar: only UTC means the same on both sides
// there. `TOPICS_PARITY_SYSTEM_ZONE` names the zone of the machine, and the
// driver then takes it from the system.
const SYSTEM_ZONE = process.env.TOPICS_PARITY_SYSTEM_ZONE;
const ZONES = SYSTEM_ZONE ? ["UTC", SYSTEM_ZONE] : process.platform === "win32" ? ["UTC"] : ["UTC", "Europe/Rome", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe"];
describe.each(ZONES)("why a card waits, in %s", (zone) => {
  const before = process.env.TZ;
  const main = () => driver;
  let shared: ReturnType<typeof startOverflowDriver>;
  beforeAll(() => {
    shared = main();
    process.env.TZ = zone;
    driver = startOverflowDriver(DEFAULT_WORKTREE_DISK_FLOOR_GB, zone === SYSTEM_ZONE ? undefined : zone);
  });
  afterAll(() => {
    driver.stop();
    driver = shared;
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });

  test("the clock", async () => {
    const times = [
      "", "soon", "2026", "2026-08", "2026-08-12", "2026-08-12T10:00", "2026-08-12 10:00:00", "2026-08-12 10:00:00Z", "2026-08-12T10:00:00.1239999Z", "2026-08-12T24:00:00", "2026-08-12T24:00:01", "2026-02-30T07:00",
      "2026-08-12T10:00:00+0200", "2026-08-12T10:00:00-05:30", "2026-08-12T10:00:00+24:00", "2026-13-01", "+002026-08-12T10:00:00Z", " 2026-08-12T10:00:00Z", "2026-08-12T10Z",
      ...["2026-03-29", "2026-10-25", "2026-03-08", "2026-11-01", "2026-04-05", "2026-10-04"].flatMap((day) =>
        Array.from({ length: 12 }, (_, i) => `${day}T0${Math.floor(i / 2)}:${i % 2 ? 45 : 15}:00`).flatMap((at) => [at, `${at}Z`])),
      ...Array.from({ length: 300 }, () => new Date(Date.UTC(2000 + Math.floor(random() * 36), Math.floor(random() * 12), 1 + Math.floor(random() * 28), Math.floor(random() * 24), Math.floor(random() * 60))).toISOString()),
    ];
    // The probe first: without it a side that ignores `TZ` would agree with itself.
    expect(new Date("2026-08-12T10:00:00Z").getTimezoneOffset()).toBe({ UTC: 0, "Europe/Rome": -120, "America/New_York": 240, "Asia/Kolkata": -330, "Australia/Lord_Howe": -630 }[zone]!);
    await same("clock", times, (iso: string) => queue.formatClock(iso));
  });

  test("the reason and its three sentences", async () => {
    const words = Object.fromEntries(Object.entries(IT as Record<string, string>).filter(([key]) => key.startsWith("board.queue.")));
    const inputs = Array.from({ length: 6000 }, () => ({
      words,
      task: tidy({
        status: one(["todo", "todo", "todo", "todo", "todo", "in_progress", "backlog", "review", "done", "other"]), parentTaskId: one([null, null, null, null, "p", ""]),
        dispatchState: one([null, null, "queued", "queued", "starting", "working", "waiting", "needs_input", "delivered"]), dispatchAttempts: one([0, 0, 1, 2, 9]),
        dispatchDeferredUntil: one([null, null, null, "", "2026-08-12T10:12:00.000Z", "2026-08-12T11:30:29.999Z", "2026-08-12T11:30:30.000Z", "2026-08-12T10:00:00.001Z", "2026-08-13 06:52:00", "2026-08-01T00:00:00.000Z", "soon", "\u{1f600}"]),
        dispatchError: one([undefined, null, "", "UAT", "node_unreachable", "waiting-memory"]), scheduledBy: one([undefined, undefined, undefined, "", "cron"]), deliveredReason: one([undefined, null, "parked_children"]),
        blockedByTaskId: one([null, null, null, "", "0123456789ab", "b\u00e9\u{1f600}c12345"]), blockedBy: one([null, { id: "b", text: "Photos", status: "todo", archived: false }, { id: "b", text: "x", status: "done", archived: false }, { id: "b", text: "x", status: "todo", archived: true }]),
        assignedTo: one([undefined, null, null, "", "me"]), machineId: one([undefined, null, "pc-1"]), updatedAt: one([undefined, null, "", "x", "2026-08-12T09:48:00.000Z", "2026-08-12T09:00:30.000Z", "2026-08-12T09:00:31.000Z", "2026-08-11T06:00:00Z", "2026-08-12T10:00:01Z", "2026-08-12 03:00:00"]),
      }),
      ctx: tidy({
        now: one([ISO_NOW, ISO_NOW, ISO_NOW, "2026-08-12 10:00:00", "now"]), autoDispatch: random() < 0.9, nodeName: one([undefined, null, "", "PC"]), retryCap: one([2, 2, 5]), ahead: one([0, 1, 3]),
        heavyHeld: one([undefined, false, false, true]), heavyInFlight: one([undefined, false, false, true]), behind: one([undefined, 0, 1, 7]),
        dispatchBlock: one([undefined, null, null, ...["resources", "pressure", "spend", "plan", "paused"].map((kind) => ({ kind, reason: "1,8 GB" })), { kind: "resources", reason: "waiting-memory" }]),
        nodeWaking: one([undefined, null, null, { node: "PC", nextAt: "2026-08-12T10:07:00.000Z" }]), cloudPaceHold: one([undefined, null, "", "pace"]), cloudRefusal: one([undefined, null, { repo: "a/b", until: "2026-12-18T04:00:00.000Z" }]),
        projectPaused: one([undefined, false, false, true]), memoryWait: one([undefined, null, { needGB: 4, freeGB: 1.43 }, { needGB: 4.25, freeGB: 5.05 }, { needGB: 0.15, freeGB: null }, { needGB: 10, freeGB: 0.35 }]),
        elsewhere: one([undefined, null, { where: "node", label: "PC" }, { where: "cloud", label: "https://x" }, { where: "pr", label: "#1" }]), parentStatus: one([null, "in_progress", "review"]), projectless: random() < 0.1, openSubtasks: one([0, 0, 1, 2]),
      }),
    }));
    const kinds = new Set<string>();
    await same("chip", inputs, ({ task, ctx }: { task: never; ctx: never }) => {
      const reason = queue.deriveQueueReason(task, ctx);
      if (reason) kinds.add(reason.kind);
      // The driver interpolates in one pass per name; the fixtures hold no value that looks like another name.
      return { reason, text: reason && queueReasonText(reason, (key, vars) => interpolate(words[key] ?? "", vars)) };
    });
    expect(kinds.size).toBe(Object.keys(queue.QUEUE_REASON_MESSAGE_KEYS).length - 1);
    await same("messageKeys", [null], () => Object.entries(queue.QUEUE_REASON_MESSAGE_KEYS).sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b)));
  });
});

/** The order in which the driver lists the kinds. */
const ORDER = ["cloud_pace", "cloud_refused", "node_waking", "slot", "blocked", "deferred", "attempts", "dispatch_off", "no_project", "parent_turn", "parent_idle", "heavy_hold", "heavy_busy",
  "resource_floor", "resource_pressure", "spend_cap", "node_unreachable", "project-paused", "plan_window", "checklist_frozen", "children_parked", "parked", "no_agent", "unknown"];
