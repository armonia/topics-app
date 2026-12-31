/**
 * The `checks` group in Rust against the Bun code it comes from: the same
 * questions to both, the same answers, errors and log lines included.
 *
 *   cargo build --no-default-features --features checks --bin driver_checks --manifest-path native/server-review/Cargo.toml
 *   bun test ./native/server-review/parity/checks.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { staleStreamVerdict } from "../../../server/lib/stale-stream-verdict";
import { _resetCardMemPeaks, cardMemPeakGB } from "../../../server/lib/card-memory-peaks";
import { regenerationPromptBlock } from "../../../server/routes/regenerate-evidence";
import { createReviewSweep, orderForSweep, unmeasuredInReview } from "../../../server/routes/tasks-review-sweep";
import { freezableRuns } from "../../../server/services/budget-governor";
import { CHECKS_LEG_MS, ChecksInterruptedError, clampLegMs, createChecksGate, type ChecksLane } from "../../../server/services/checks-gate";
import { isChecksHold, sweepStaleChecksLights } from "../../../server/services/checks-lights";
import * as rc from "../../../server/services/review-checks";
import * as brakes from "../../../server/services/review-checks-brakes";
import { createStaleChecksNoter } from "../../../server/services/stale-checks-note";
import { parseChecksCi, parseChecksJson, parseChecksProgress } from "../../../server/services/tasks-checks";
import { capReviewBounce, isHeldByBounceCap } from "../../../server/services/tasks/review-bounce";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

const DRIVER = process.env.TOPICS_CHECKS_DRIVER
  ?? join(import.meta.dir, "../target/debug", process.platform === "win32" ? "driver_checks.exe" : "driver_checks");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- questions are free JSON, read by the driver
type Json = any;
type Question = { op: string } & Record<string, Json>;

let ask: (questions: Question[]) => Promise<Json[]>;
let stop: () => void;
const root = realpathSync(mkdtempSync(join(tmpdir(), "checks-parity-")));
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: see the head of this file`);
  // The same round on both sides: no slack from the load of the moment, no remote queue.
  for (const [name, value] of Object.entries({ TOPICS_TEST_TIME_SLACK: "1", TOPICS_HEAVY_CHECK_QUEUE: undefined, TOPICS_GATE_SLOTS: undefined })) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"], env: process.env });
  const waiting: Array<{ done(line: string): void; fail(e: Error): void }> = [];
  createInterface({ input: child.stdout }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.fail(new Error(`driver exited ${code}`)); });
  ask = (questions) => new Promise<string>((done, fail) => {
    waiting.push({ done, fail });
    child.stdin.write(`${JSON.stringify(questions)}\n`);
  }).then((line) => JSON.parse(line) as Json[]);
  stop = () => void child.stdin.end();
});

afterAll(() => {
  stop?.();
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  rmSync(root, { recursive: true, force: true });
});

/** As it leaves over JSON; half a surrogate pair is U+FFFD once written as UTF-8. */
function wire(value: unknown): Json {
  return JSON.parse(JSON.stringify(value ?? null), (_k, v) => (typeof v === "string" ? v.toWellFormed() : v)) as Json;
}

async function same(questions: Question[], bun: (q: Json) => unknown): Promise<void> {
  const rust = await ask(questions);
  for (const [i, q] of questions.entries()) {
    expect({ q, a: rust[i] }).toEqual({ q, a: wire(await bun(q)) });
  }
}

/** The log lines Bun prints while `body` runs, into `events`. */
async function logging<T>(events: Json[], body: () => Promise<T>): Promise<T> {
  const said = (...args: unknown[]) => { events.push({ log: args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ") }); };
  const spies = [spyOn(console, "log").mockImplementation(said), spyOn(console, "warn").mockImplementation(said), spyOn(console, "error").mockImplementation(said)];
  try { return await body(); } finally { for (const s of spies) s.mockRestore(); }
}

/** A repeatable sequence of picks. */
function dice(seed: number) {
  let s = seed;
  const next = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  return { pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, int: (max: number) => Math.floor(next() * max), next };
}

describe("rules on values", () => {
  test("the setting of the checks, read and written", async () => {
    const raws = [
      null, "", "  ", "{", "{}", "3", "null", '"bun test"', "[]", '["bun test"," lint ","",3,null,true]',
      '[{"name":"a","cmd":"b"},{"name":" ","cmd":" c "},{"cmd":"d"},{"name":"x"},{"name":3,"cmd":4.50},{"name":null,"cmd":null},{"cmd":["a",null,2]},{"cmd":{"a":1}},{"cmd":true},{"cmd":false}]',
      JSON.stringify(Array.from({ length: 9 }, (_, i) => `c${i}`)), '["","a","","b","c","d","e","f","g","h"]', '[["a"],"\\u00a0b\\ufeff"]',
    ];
    await same(raws.map((raw) => ({ op: "parse", raw })), (q) => rc.parseReviewChecks(q.raw));
    const lists = [[], [{ name: "", cmd: "" }], [{ name: " a ", cmd: " b " }, { name: "", cmd: "c" }, { name: "d", cmd: " " }], Array.from({ length: 9 }, (_, i) => ({ name: `n${i}`, cmd: `"c${i}"\n` }))];
    await same(lists.map((checks) => ({ op: "serialize", checks })), (q) => rc.serializeReviewChecks(q.checks));
    await same([{ op: "rails" }], () => rc.STATIC_RAILS_CHECK);
    await same([{ op: "constants" }], () => [rc.TOUCHED_TESTS_CHECK, rc.QUEUE_DELEGATED_NOTE, CHECKS_LEG_MS]);
  });

  test("the tail of an output", async () => {
    const d = dice(7);
    const rows = ["(pass) a", "  (skip) b", "(fail) c", "error: x", "error: x", "", "   ", "exit 1", "\x1b[1m(node:12) Warning: The 'NO_COLOR' env is ignored due to x",
      "(node:) Warning: The 'NO_COLOR' env is ignored", "\x1b[33m\x1b[0m (Use `node --trace-warnings ...` to show", "\u00a0(pass) nbsp", "è 😀", "tail\r", "(passed) no", "x   [x2]"];
    const texts = ["", "\n\n", " \t\n", "one", ...Array.from({ length: 300 }, () => Array.from({ length: d.int(90) }, () => (d.int(4) ? d.pick(rows) : `line ${d.int(60)}`)).join("\n") + d.pick(["", "\n", "\n \n\ufeff"]))];
    await same(texts.map((raw) => ({ op: "tail", raw })), (q) => rc.failureTail(q.raw));
  });

  test("the checks_json column", async () => {
    const raws = [null, "", " ", "x", "[]", "{}", "null", "4", '"s"', '[{"name":"a","z":1,"b":[1.0]}]', '{"runs":[]}', '{"runs":[1,null]}', '{"runs":{}}',
      ...["1,2", "0,3", "3,3", "4,3", "-1,3", "0,0", "1.5,2", '"1",2', "null,2", "1e400,2"].map((p) => `{"runs":[{"ok":true}],"progress":{"done":${p.split(",")[0]},"total":${p.split(",")[1]}}}`),
      ...['[{"name":"a","state":"running","since":5,"x":1},{"name":"b","state":"pass","ms":1.5}]', '[{"name":"a","state":"odd"},{"name":2,"state":"pass"},null,4,{"name":"","state":"waiting","ms":"9"}]', "[]", "{}", "null"]
        .map((steps) => `{"progress":{"done":0,"total":2,"steps":${steps}}}`),
      '{"progress":[1]}', '{"progress":null}', '{"progress":{"done":1}}', '[{"progress":{"done":1,"total":2}}]',
      ...['{"prUrl":"https://a"}', '{"prUrl":"https://a","runUrl":"https://b"}', '{"prUrl":"https://a","runUrl":"http://b"}', '{"prUrl":"http://a"}', '{"runUrl":"https://b"}', '"https://a"', "null", "[]"].map((ci) => `{"ci":${ci}}`)];
    await same(raws.filter((r) => !r?.includes("1e400")).map((raw) => ({ op: "column", raw })), (q) => [parseChecksJson(q.raw), parseChecksProgress(q.raw), parseChecksCi(q.raw)]);
  });

  test("what a round says, on two thousand rounds", async () => {
    const d = dice(11);
    const steps = ["Typecheck (client + server ratchet + e2e) failure", "Lint client + relay worker + server (eslint) failure", "gates failure", ""];
    const some = <T>(value: T, one = 5): T | undefined => (d.int(one) ? undefined : value);
    const run = () => {
      const cmd = d.pick(["bun run lint", "bun run typecheck", "github-ci:e2e", "github-ci:unit", " github-ci:gates ", "github-ci:gates"]);
      const ok = d.int(3) > 0;
      return {
        name: d.pick(["lint", cmd, "x".repeat(64), "x".repeat(65), "😀".repeat(33)]), cmd, ok, code: d.pick([0, 1, 2, 137, null]),
        ms: d.pick([0, 7, 999, 1000, 1250, 1750, 59_999, 60_000, 90_000, 150_000, 599_500, d.int(4_000_000)]),
        timedOut: !ok && d.int(4) === 0, notMeasured: some(true), skipped: some(true), deferredToQueue: some(true, 2), queuedMs: some(d.pick([0, 400, 61_250, 5_000_000])),
        slowdown: some(d.pick([0, 1.5, 2.25, 2.75, 3])), tail: d.pick(["", "boom\nexit 1", d.pick(steps), `${steps[0]}\n${steps[1]}`]), spawnError: some(d.pick(["", "ENOENT: gone"])), ciRunRed: some(d.pick(["", "e2e.yml #3"])),
      };
    };
    const questions = Array.from({ length: 2000 }, () => ({
      op: "say", runs: wire(Array.from({ length: d.int(5) }, run)), expected: d.pick([null, 0, 1, 2, 3, 4]), commit: d.pick([null, "", "abc", "0123456789abcdef", "é😀é😀é😀"]), queue: d.pick(["on", "off", "unknown"]),
    }));
    await same(questions, (q) => [
      rc.checksVerdict(q.runs, q.expected ?? undefined), rc.formatChecksComment(q.runs, { commit: q.commit }), rc.formatChecksThreadSummary(q.runs),
      rc.unmeasuredDelegatedToQueue(q.runs, q.expected ?? 0, q.queue), rc.queueSkipsRealign(q.queue),
    ]);
  });

  test("the line of the wait", async () => {
    const checks = [{ name: "lint", cmd: "l" }, { name: "", cmd: "x" }, { name: "e2e-ci", cmd: "github-ci:e2e" }, { name: "unit", cmd: "u" }];
    const questions = [];
    for (const done of [null, -2, 0, 1, 2, 3, 4, 9]) for (const total of [0, 3, 4, 7]) for (const elapsedMs of [-5, 0, 59_999, 60_000, 605_900]) for (const n of [0, 4]) questions.push({ op: "wait", done, total, elapsedMs, checks: checks.slice(0, n) });
    await same(questions, (q) => rc.formatChecksWait(q));
  });

  test("the leg a caller asks for", async () => {
    await same([null, "9", 0, -1, 1, 99.4, 100.5, 1234.5, 25_000, 119_999.5, 120_001, 1e12, true, {}].map((raw) => ({ op: "clamp", raw })), (q) => clampLegMs(q.raw));
  });

  test("a silent turn, the whole grid", async () => {
    const questions = [];
    for (const silentMs of [100, 180_000, 180_001, 600_000, 900_000]) for (const childAlive of [true, false, undefined]) for (const alreadyResynced of [true, false])
      for (const toolRunning of [true, false, undefined]) for (const trueSilenceMs of [undefined, 599_999, 600_000]) for (const toolRunningMs of [undefined, 1_799_999, 1_800_000])
        for (const waitingOnOurChecks of [true, undefined]) for (const own of [{}, { frozenMs: 200_000, toolStuckMs: 1000 }]) questions.push({ op: "stream", silentMs, timeoutMs: 180_000, childAlive, alreadyResynced, toolRunning, trueSilenceMs, toolRunningMs, waitingOnOurChecks, ...own });
    await same(questions, (q) => staleStreamVerdict(q));
  });

  test("the evidence of a rewritten turn", async () => {
    const calls = [
      { name: " Bash ", args: { command: "ls\n-la" }, status: "done", result: "a\r\nb" }, { name: "", args: {}, result: "" }, {}, { name: "Read", args: { a: 1, "10": 2, "2": [1.0, null] }, error: "bad\nthing" },
      { name: "X", args: { only: { z: 1e21, a: "è" } }, detail: { output: "from detail" } }, { name: "Y", args: ["one"], status: "", error: "" }, { name: "Z", args: "text", result: "😀".repeat(30) }, { args: null, result: "x".repeat(4100) },
      { name: "E", args: { empty: "" } },
    ];
    const limits = [undefined, { maxCalls: 2 }, { maxChars: 7 }, { maxCalls: 0, maxChars: 0 }, { maxCalls: 50, maxChars: 21 }];
    const lists = [[], ...calls.map((c) => [c]), calls, [...calls, ...calls, ...calls]];
    await same(lists.flatMap((l) => limits.map((lim) => ({ op: "regenerate", calls: l, limits: lim }))), (q) => regenerationPromptBlock(q.calls, q.limits));
  });

  test("what the checkout declares and what its diff touches", async () => {
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { env: gitEnv(), cwd });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr)}`);
    };
    const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
    const packages = ['{"scripts":{"gates:fast":"x"}}', '{"scripts":{"check:spec-append":"x","test:touched:review":"y","gates:fast":3}}', "{", "null", '{"scripts":["a"]}', '\ufeff{"scripts":{"gates:fast":"x"}}'];
    const dirs = [join(root, "nowhere"), ...packages.map((p, i) => { const d = join(root, `pkg${i}`); put(join(d, "package.json"), p); return d; })];
    const touched = [["desktop-tauri/a.rs"], ["desktop-tauri/a.rs", "src/b.ts"], ["ops/launchd/x.plist"], ["launchd-agent.sh"], ["src/launchdx.ts"], ["a/xdarwin/b"], ["a/darwin_b.ts"], ["darwin"], ["un nome.txt"], []];
    for (const [i, files] of touched.entries()) {
      const dir = join(root, `repo${i}`);
      put(join(dir, "seed"), "1");
      git(dir, "init", "-q", "-b", i % 2 ? "main" : "trunk");
      git(dir, "add", "."); git(dir, "commit", "-qm", "seed");
      if (i % 2 === 0) git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(dir, "checkout", "-qb", "work");
      for (const f of files) put(join(dir, f), "2");
      if (files.length) { git(dir, "add", "."); git(dir, "commit", "-qm", "work"); }
      dirs.push(dir);
    }
    await same(dirs.map((cwd) => ({ op: "checkout", cwd })), (q) => [rc.ownReviewChecks(q.cwd), rc.hasTouchedTests(q.cwd), rc.isMacOnlyDiff(q.cwd)]);
  }, 30_000);

  test("whether a command starts, on four thousand machines", async () => {
    const d = dice(3);
    const questions = Array.from({ length: 4000 }, () => ({
      op: "decision",
      held: { measurable: d.int(8) > 0, latestGB: 5, heldGB: d.pick([null, 1, 2.9, 3, 5.2, 20]), coveredMs: 1000 },
      swap: { sustained: d.int(3) === 0, pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null, coveredMs: 0 },
      floorGB: d.pick([0, 3, 6]), loadPerCore: d.pick([undefined, 0.5, 2, 2.1, 3.5]), otherRoundRelease: d.pick([null, { at: 0, running: true }, { at: 0, running: false }, { at: 900_000, running: true }]),
      olderWaiter: d.int(2) === 0, now: d.pick([119_999, 120_000, 1_000_000]), spent: { calmFloor: d.pick([0, 179_999, 180_000]), load: d.pick([0, 1_800_000]), other: d.pick([0, 60_000, 1_800_000]) },
      maxWaitMs: d.pick([60_000, 1_800_000]), sinceBootMs: d.pick([undefined, -1, 0, 599_999, 600_000]),
    }));
    await same(questions, (q) => brakes.releaseDecision(q));
  });
});

describe("the card and its board", () => {
  const ASK = "aspetta: owner \u2014 Questa card è già tornata in lavoro 3 volte dalla review: come si procede?";
  const RESET = "Tetto ai rimbalzi azzerato: una persona ha deciso sulla card.";
  const back = (author: string | null) => ["t1", author, "status", "review→in_progress (x)"];

  test("the cap on the send backs", async () => {
    const histories = [[], [back("system"), back("agent:a")], [back("system"), back("agent:a"), back(null)], [back("system"), back("system"), back("system")], [back("Anna"), back("Anna"), back("Anna"), back("agent")],
      [back("verifier"), back(" dispatcher "), back("schedule"), back("user")], [back("agent"), back("agent"), back("agent"), ["t1", "system", "service", RESET], back("agent")],
      [back("agent:x"), back("agent:x"), back("agent:x"), back("agent:x"), ["t2", "agent:x", "status", "review→in_progress"], ["t1", "agent:x", "note", "review→in_progress"]]];
    const questions = [];
    for (const comments of histories) for (const [actor, by] of [["human", "Anna"], ["human", " system "], ["human", null], ["agent", "agent:x"], ["human", "agent:x"], ["system", "dispatcher"]])
      for (const status of ["in_progress", "done", "review", null]) for (const [description, patchDescription] of [["", null], ["a\n\nb", null], [`a\n\n\n\n${ASK}\n\n\nb\n`, null], ["old", ASK], [null, null]])
        for (const covers of [[], ["ui"]]) questions.push({ op: "bounce", comments, actor, by, status, description, patchDescription, covers, broken: status === "done" });
    questions.push({ ...questions[0]!, parent: "p" }, { ...questions[0]!, current: "todo" });
    await same(questions, (q) => {
      const db = new Database(":memory:");
      db.run("CREATE TABLE task_comments (task_id TEXT, author TEXT, kind TEXT, content TEXT)");
      db.run("CREATE TABLE board_workflow_rules (x TEXT)");
      for (const c of q.comments) db.run("INSERT INTO task_comments VALUES (?, ?, ?, ?)", c);
      const events: Json[] = [];
      const svc = {
        addComment: (c: Json) => { events.push({ comment: [c.taskId, c.content] }); if (q.broken) throw new Error("no"); },
        setLandIntent: (l: Json) => { events.push({ land: l.taskId }); },
      } as unknown as Parameters<typeof capReviewBounce>[0];
      const patch = { status: q.status ?? undefined, description: q.patchDescription ?? undefined };
      const out = capReviewBounce(svc, coveredDb(db, q.covers), { parent_task_id: q.parent, description: q.description, project_id: "p1" }, q.current ?? "review", "t1", patch, q.actor, q.by);
      const named = (v: string | null | undefined) => v?.replaceAll(owner(), "owner") ?? null;
      return { patch: { status: out.status ?? null, description: named(out.description) }, events: events.map((e) => (e.comment ? { comment: [e.comment[0], named(e.comment[1])] } : e)), held: isHeldByBounceCap(q.description) };
    });
  });

  test("a session waiting for our checks, and the lights left on", async () => {
    const tasks = [["a", "in_progress", "abcd-1234"], ["b", "review", "ffff-1"], ["c", "in_progress", "100%x"]];
    const holds: Question[] = [];
    for (const key of ["topic:abcd", "abcd-1234", "topic:ffff", "topic:", "", "topic:zz", "topic:1_0"]) for (const running of [null, [], ["a"], ["b", "c"]]) holds.push({ op: "hold", tasks, key, running });
    holds.push({ op: "hold", tasks: [], noTable: true, key: "topic:a", running: ["a"] });
    const db = (q: Json) => {
      const d = new Database(":memory:");
      if (!q.noTable) d.run("CREATE TABLE tasks (id TEXT, status TEXT, assigned_topic_id TEXT)");
      for (const t of q.tasks) d.run("INSERT INTO tasks VALUES (?, ?, ?)", t);
      return d;
    };
    const live = (q: Json) => (q.running ? (id: string) => (q.running as string[]).includes(id) : null);
    await same(holds, (q) => isChecksHold(db(q), live(q), q.key));
    await same([{ op: "lights", lit: ["a", "b", "c"], running: ["b"] }, { op: "lights", lit: ["b"], running: ["b"] }, { op: "lights", lit: ["a"], running: null }, { op: "lights", lit: "db is locked", running: [] }], (q) => {
      const events: Json[] = [];
      const orphaned = sweepStaleChecksLights({
        clearStale: (isLive) => { if (typeof q.lit === "string") throw new Error(q.lit); return (q.lit as string[]).filter((id) => !isLive(id)); },
        isRunning: live(q), announce: (id) => { events.push({ announce: id }); }, resume: (id) => { events.push({ resume: id }); }, warn: (log) => { events.push({ log }); },
      });
      return { orphaned, events };
    });
    await same([{ op: "notes", calls: [["t", null, "c1"], ["t", null, "c1"], ["t", "c0", "c1"], ["u", "", "c1"], ["t", null, "c1"]] }], (q) => {
      const said: Json[] = [];
      const note = createStaleChecksNoter({ addComment: (c) => { said.push([c.taskId, `stale ${!c.content.includes("nessuna versione")}`]); throw new Error("not written"); } });
      for (const c of q.calls) note(c[0], c[1], c[2]);
      return said;
    });
  });
});

/** The owner the running server would name: only its place in the texts is compared. */
let ownerSeen = "";
function owner(): string {
  if (!ownerSeen) {
    const db = new Database(":memory:");
    db.run("CREATE TABLE task_comments (task_id TEXT, author TEXT, kind TEXT, content TEXT)");
    for (let i = 0; i < 3; i++) db.run("INSERT INTO task_comments VALUES ('t', 'agent', 'status', 'review→in_progress')");
    const svc = { addComment() {}, setLandIntent() {} } as unknown as Parameters<typeof capReviewBounce>[0];
    const out = capReviewBounce(svc, db, { description: "" }, "review", "t", { status: "in_progress", description: undefined as string | undefined }, "agent", "agent");
    ownerSeen = /^aspetta: (.+?) \u2014 /m.exec(out.description ?? "")?.[1] ?? "?";
  }
  return ownerSeen;
}

/** The rules of the board, answered for `readWorkflowRules` whatever table it reads. */
function coveredDb(db: Database, covers: string[]): Database {
  return new Proxy(db, {
    get(target, name) {
      const own = Reflect.get(target, name) as unknown;
      if (name !== "prepare" && name !== "query") return typeof own === "function" ? (own as (...a: unknown[]) => unknown).bind(target) : own;
      return (sql: string) => (sql.includes("task_comments") ? target.prepare(sql) : { get: () => (covers.length ? { reviewer_covers: JSON.stringify(covers) } : null), all: () => [] });
    },
  });
}

describe("the brakes", () => {
  const window = (gb: number | null) => ({ measurable: true, latestGB: gb, heldGB: gb, coveredMs: 90_500 });
  const calm = { sustained: false, pagesReadBackPerS: 1, debtGBPerMin: 0, swapPct: null, coveredMs: 60_000 };
  const thrash = { sustained: true, pagesReadBackPerS: 33.6, debtGBPerMin: 8.8, swapPct: 0.92, coveredMs: 60_000 };
  const base = { op: "waiter", held: [[0, window(20)]], swap: [[0, calm]], floorGB: [[0, 6]], untilMs: 600_000, rounds: [{ from: 0, commands: [["a1", 30_000], ["a2", 30_000], ["a3", 30_000]] }, { from: 0, commands: [["b1", 30_000], ["b2", 10_000]] }] };

  async function bunWaiter(q: Json): Promise<Json> {
    brakes._resetReleaseSpacing();
    let now = 0;
    // First the running commands, then the waits: a command ends before anybody polls.
    const working: Array<() => void> = [];
    const polling: Array<() => void> = [];
    const work = () => new Promise<void>((r) => { working.push(r); });
    const sleep = () => new Promise<void>((r) => { polling.push(r); });
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    const read = (timeline: Json[]) => () => {
      const value = timeline.findLast((e) => e[0] <= now)?.[1];
      if (value === "throw") throw new Error("no reading");
      return value;
    };
    const events: Json[] = [];
    // Apart from the log: which of the two comes first within one step is nobody's promise.
    const starts: Json[] = [];
    const floor: brakes.MemoryFloor = {
      held: read(q.held), swap: read(q.swap), floorGB: read(q.floorGB), loadPerCore: q.load && read(q.load), bootedAt: q.bootedAt == null ? undefined : () => q.bootedAt,
      maxWaitMs: q.maxWaitMs, now: () => now, sleep,
    };
    const abort = new AbortController();
    return logging(events, async () => {
      for (const [i, round] of (q.rounds as Json[]).entries()) {
        const wait = brakes.memoryWaiter(floor, i === 0 ? abort.signal : undefined, `card${i}`);
        void (async () => {
          while (now < round.from) await work();
          for (const [name, ms] of round.commands) {
            const released = await wait(name);
            starts.push({ start: name, at: now });
            const until = now + ms;
            while (now < until) await work();
            released();
          }
        })();
      }
      await settle();
      while (now < q.untilMs) {
        if (q.abortAt != null && now >= q.abortAt) abort.abort();
        now += q.stepMs ?? 5_000;
        for (const sleepers of [working, polling]) {
          for (const wake of sleepers.splice(0)) wake();
          await settle();
        }
        const waiting = brakes.memoryWaiting().map((w) => w.taskId);
        const last = events.findLast((e) => "waiting" in e)?.waiting;
        if (JSON.stringify(last) !== JSON.stringify(waiting)) events.push({ waiting });
      }
      const holds = brakes.memoryBrakeHolds(floor);
      return { events: [...events], starts, holds };
    });
  }

  test("two rounds share a loaded machine", async () => {
    await same([
      base,
      { ...base, rounds: [base.rounds[0], { from: 10_000, commands: [["b1", 5_000]] }, { from: 5_000, commands: [["c1", 200_000], ["c2", 0]] }], untilMs: 1_500_000 },
      { ...base, held: [[0, window(null)], [120_000, window(5.25)], [200_000, window(20)]] },
      { ...base, held: [[0, window(5.2)]], untilMs: 900_000 },
      { ...base, held: [[0, window(5.2)]], swap: [[0, thrash], [200_000, calm]], untilMs: 1_200_000 },
      { ...base, swap: [[0, thrash]], untilMs: 2_600_000, stepMs: 20_000 },
      { ...base, swap: [[0, thrash]], bootedAt: 0, maxWaitMs: 60_000, untilMs: 1_200_000 },
      { ...base, swap: [[0, thrash]], bootedAt: 50_000, maxWaitMs: 60_000, untilMs: 300_000 },
      { ...base, load: [[0, 2.5], [90_000, 1]] },
      { ...base, load: [[0, 2.5]], maxWaitMs: 60_000, untilMs: 900_000 },
      { ...base, load: [[0, "throw"]], held: [[0, "throw"]], swap: [[0, "throw"]] },
      { ...base, floorGB: [[0, "throw"]], held: [[0, window(2.95)]], untilMs: 700_000 },
      { ...base, floorGB: [[0, 0]], held: [[0, window(null)]] },
      { ...base, held: [[0, window(1)]], abortAt: 20_000, untilMs: 700_000 },
      { ...base, held: [[0, { measurable: false, latestGB: null, heldGB: null, coveredMs: 0 }]], swap: [[0, thrash]] },
    ], bunWaiter);
  }, 30_000);

  test("the youngest heavy round is interrupted under sustained swap", async () => {
    const run = (id: string, over: Json = {}) => ({ id, pid: 100 + id.length, name: `check ${id}`, taskId: `task-${id}-0123456789`, startedAt: 1000, roundStartedAt: 1000, commit: "c1", treeKB: 1_300_000, ...over });
    const [a, b, light] = [run("a"), run("bb", { roundStartedAt: 61_500 }), run("ccc", { treeKB: 900_000, startedAt: 90_000 })];
    const tick = (now: number, runs: Json[], swap: Json = thrash, foreign?: number) => ({ now, runs, swap, foreign });
    await same([
      { op: "swap", ticks: [tick(100_000, [a, b, light]), { round: b.taskId }, { round: b.taskId }, tick(110_000, [a, b]), tick(230_000, [a, b]), tick(360_000, [b]), tick(370_000, [b]), { forget: b.taskId }, tick(380_000, [b])] },
      { op: "swap", ticks: [tick(0, []), tick(10_000, [light]), tick(20_000, [], calm), tick(200_000, [], calm), tick(320_000, [], calm), tick(330_000, [], calm), tick(340_000, [])] },
      { op: "swap", ticks: [tick(0, [], calm), tick(200_000, [a, run("bb", { taskId: undefined }), run("d", { roundStartedAt: undefined, startedAt: 5000, commit: undefined, treeKB: 1_220_703.125 })], thrash, 100_000), tick(230_000, [a, run("d", { roundStartedAt: undefined, startedAt: 5000, commit: undefined, treeKB: 1_220_703.125 })], thrash, 100_000)] },
    ], (q) => {
      brakes._resetSwapBrake();
      let now = 0;
      const events: Json[] = [];
      const brake = brakes.createSwapBrake({ kill: async (kill) => { events.push({ kill }); }, note: (task, note) => { events.push({ note: [task, note] }); throw new Error("not written"); }, log: (log) => { events.push({ log }); }, now: () => now });
      for (const t of q.ticks) {
        if (t.forget) { brakes.forgetDelivery(t.forget); continue; }
        if (t.round) { let cut = null; try { brakes.throwIfInterrupted(t.round); } catch (e) { cut = (e as Error).message; } events.push({ round: cut }); continue; }
        now = t.now;
        const out = brake.tick(t.swap, t.runs, t.foreign);
        events.push({ tick: [out.interrupted, out.skipped], counts: t.runs.map((r: Json) => brakes.deliveryInterruptionCount(r.taskId ?? "", r.commit ?? null)) });
      }
      return events;
    });
  });
});

describe("the gate and the sweep", () => {
  test("legs, queue, lanes, verdicts and cancellations", async () => {
    const keys = ["a", "b", "c"];
    const scenario = (maxConcurrent: number, ...actions: Json[]) => ({ op: "gate", maxConcurrent, keys, actions });
    await same([
      scenario(1, ["leg", "a", "c1"], ["leg", "a", "c1"], ["leg", "b", "c1"], ["tell", "a", "ok", true], ["leg", "a", "c1"], ["leg", "a", "c2"], ["tell", "b", "ok", false], ["leg", "b", "c1"], ["advance", 1000], ["leg", "b", "c1"], ["advance", 1], ["leg", "b", "c1"], ["forget", "a"], ["leg", "a", "c1"]),
      scenario(1, ["leg", "a", "c1"], ["leg", "b", null], ["leg", "c", "c1"], ["tell", "a", "release"], ["tell", "a", "release"], ["leg", "a", "c1"], ["tell", "a", "ok", true], ["cancel", "c"], ["leg", "c", "c1"], ["cancel", "b"], ["leg", "b", null], ["cancel", "zz"]),
      scenario(2, ["leg", "a", "c1"], ["leg", "b", "c1"], ["leg", "c", "c1"], ["tell", "b", "null"], ["leg", "b", "c1"], ["tell", "a", "boom"], ["leg", "a", "c1"], ["tell", "c", "swap"], ["leg", "c", "c1"], ["tell", "c", "shutdown"]),
      scenario(0, ["leg", "a", "c1"], ["leg", "a", "c2"], ["tell", "a", "ok", true], ["leg", "a", "c2"], ["leg", "a", "c1"], ["cancel", "a"], ["cancel", "a"]),
    ], async (q) => {
      let now = 0;
      const events: Json[] = [];
      const orders = new Map<string, (order: [string, Json]) => void>();
      return logging(events, async () => {
        const gate = createChecksGate({ maxConcurrent: q.maxConcurrent, retainMs: 1000, now: () => now });
        const out: Json[] = [];
        for (const [what, key, arg, value] of q.actions) {
          let got: Json = null;
          if (what === "leg") {
            got = await gate.leg(key, { commit: arg, legMs: 30, run: async (lane: ChecksLane) => {
              events.push({ ran: key });
              for (;;) {
                const [order, said] = await new Promise<[string, Json]>((done, fail) => {
                  orders.set(key, done);
                  lane.signal.addEventListener("abort", () => fail(new Error("aborted")), { once: true });
                });
                if (order === "release") lane.release();
                else if (order === "ok") return { ok: said === true, comment: "said" };
                else if (order === "swap" || order === "shutdown") throw new ChecksInterruptedError(order);
                else if (order === "boom") throw new Error("boom");
                else return null;
              }
            } });
          } else if (what === "tell") { orders.get(key)?.([arg, value]); await Bun.sleep(20); }
          else if (what === "cancel") await gate.cancel(key);
          else if (what === "forget") gate.forget(key);
          else if (what === "advance") now += key;
          await Bun.sleep(5);
          out.push({ got: wire(got), count: gate.runningCount(), keys: keys.map((k) => [gate.isRunning(k), gate.isOffLane(k), gate.verdictFor(k, "c1")]), events: events.splice(0) });
        }
        return out;
      });
    });
  }, 30_000);

  const card = { id: "card-00001", projectId: "p", deliveryCommit: "abc1234def", deliveryBranch: "topics/x", humanAsk: null, checksState: null, checksCommit: null, createdAt: "2026-01-01", landIntent: null };

  test("which cards are unmeasured, and in what order", async () => {
    const d = dice(5);
    const tasks = Array.from({ length: 600 }, (_, i) => ({
      ...card, id: `k${i}`, deliveryCommit: d.pick(["abc1234def", "abc1234", null, ""]), deliveryBranch: d.pick(["b", "b", "b", null, ""]), humanAsk: d.pick([null, null, null, " ", "guarda", "La barra non dà un esito su `abc`"]), checksState: d.pick([null, "unknown", "pass", "fail", "running"]),
      checksCommit: d.pick([null, "abc1234", "abc1234def", "abc12", "zzzzzzz"]), createdAt: `2026-01-0${1 + d.int(9)}`, landIntent: d.pick([null, "human", "auto"]),
    }));
    await same([{ op: "order", tasks }], (q) => orderForSweep(q.tasks).map((t) => [t.id, unmeasuredInReview(t)]));
  });

  test("measured again, a few times and not for ever", async () => {
    const T0 = 1_760_000_000_000;
    const record = (tries: number, commit = card.deliveryCommit) => ({ commit, at: 5, tries });
    const again: Json[] = [["remeasure"], ["remeasure"], ["advance", 1_800_000], ["remeasure"]];
    const sweeps = [
      {}, { actions: again }, { legs: ["pending", "pending", "ok"], after: "pass" }, { legs: ["ok"], after: "fail" }, { legs: ["red"], after: "fail", red: true }, { legs: ["ok"] }, { legs: ["pending", "swap"], actions: again }, { legs: ["throw"] },
      { legs: ["ok"], fails: "capture" }, { legs: Array.from({ length: 240 }, () => "pending") }, { record: record(1) }, { record: record(3, "other") }, { record: record(3) }, { record: record(3), ciGreen: true, actions: again },
      { record: record(3), covers: true, actions: again }, { record: record(3), covers: true, bounceRefused: true }, { record: record(4), covers: true }, { record: record(5), covers: true }, { record: record(3), task: { ...card, humanAsk: "x" } }, { record: record(3), bounceRefused: true, actions: again }, { record: record(3), actions: again, task: { ...card, humanAsk: "La barra non dà un esito su `abc`" } }, { record: record(3), bounceRefused: true, task: { ...card, humanAsk: "La barra non dà un esito su `abc`" } },
      ...[{ mergeable: "CONFLICTING" }, { mergeable: "MERGEABLE" }, {}, { mergeable: "CONFLICTING", task: { ...card, humanAsk: "x" } }, { mergeable: "CONFLICTING", task: { ...card, landIntent: "human" } }, { mergeable: "CONFLICTING", task: { ...card, deliveryBranch: "" } }]
        .map((o) => ({ ...o, actions: [["probe"], ["probe"], ["advance", 1_800_000], ["probe"]] })),
    ].map((o) => ({ op: "sweep", now: T0, task: card, legs: [], actions: [["remeasure"]], ...o }));
    await same(sweeps, async (q) => {
      let now = q.now as number;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const events: Json[] = [];
      const legs = [...q.legs];
      const store = new Map<string, Json>(q.record ? [["card-00001", q.record]] : []);
      const asked = { asked: true };
      try {
        return await logging(events, async () => {
          const deps = {
            svc: { agentBarred: () => false, update: (u: Json) => { events.push({ ask: [u.taskId, u.projectId, u.patch.humanAsk] }); return asked; }, get: (id: string) => (q.after ? { task: { id, projectId: "after", checksState: q.after } } : undefined) },
            broadcastToAll: (m: Json) => { if (m.task !== asked) events.push({ broadcast: [m.projectId, m.task.id] }); },
            runChecksGate: async (id: string, project: string, legMs: number, _c: unknown, first: boolean) => {
              events.push({ gate: [id, project, legMs, first] });
              const answer = legs.shift();
              if (answer === "throw") throw new Error("gate failed");
              return answer === "pending" ? { pending: true } : answer === "swap" ? { interrupted: true, reason: "swap" } : answer ? { ok: answer === "ok", comment: "said" } : null;
            },
            capturaConsegna: async (id: string) => { events.push({ capture: id }); if (q.fails === "capture") throw new Error("capture failed"); },
            nodeMeter: { measure: async (id: string) => { events.push({ node: id }); } },
            bounceRed: async (project: string, id: string) => { events.push({ bounceRed: [project, id] }); return !!q.red; },
            afterDelivery: async (project: string, id: string) => { events.push({ after: [project, id] }); },
            bounceWithReason: (project: string, id: string, why: string, how: Json) => { events.push({ bounce: [project, id, why, how?.as === "no-outcome"] }); return !q.bounceRefused; },
            returnConflict: async (project: string, id: string) => { events.push({ returnConflict: [project, id] }); return !q.bounceRefused; },
            reviewPrMergeable: async () => q.mergeable ?? null,
            reviewerCovers: () => !!q.covers, githubCiGreen: async () => !!q.ciGreen, maxConcurrent: 1,
            remeasureStore: { get: (id: string) => store.get(id), set: (id: string, r: Json) => { events.push({ store: [id, r.commit, r.at, r.tries] }); store.set(id, r); } },
          } as unknown as Parameters<typeof createReviewSweep>[0];
          const sweep = createReviewSweep(deps);
          const slot = () => events.push({ slot: [sweep.hasFreeSlot(), sweep.isMeasuring(q.task.id)] });
          for (const [what, ms] of q.actions) {
            let result: Json = null;
            if (what === "remeasure") {
              const measuring = sweep.remeasureInReview(q.task);
              // Bun runs up to the first await before it returns: what it says there comes first.
              const early = events.splice(events.findLastIndex((e) => "result" in e) + 1);
              slot();
              events.push(...early);
              try { await measuring; } catch (e) { result = { error: (e as Error).message }; }
              slot();
            } else if (what === "probe") result = await sweep.probeConflict(q.task);
            else now += ms;
            events.push({ result });
          }
          return [...events];
        });
      } finally { clock.mockRestore(); }
    });
  });
});

describe.skipIf(process.platform === "win32")("a round of real commands", () => {
  const stable = (r: Json): Json => {
    for (const run of r.runs ?? []) {
      run.ms = typeof run.ms;
      run.tail = run.tail.replace(/(pid|group) \d+/g, "$1 N");
    }
    return r;
  };

  async function bunRound(q: Json): Promise<Json> {
    _resetCardMemPeaks();
    const events: Json[] = [];
    const abort = new AbortController();
    if (q.abortAt === 0) abort.abort();
    else if (q.abortAt) setTimeout(() => abort.abort(), q.abortAt);
    if (q.stopAt) setTimeout(() => void brakes.stopReviewChecks().then((stopped) => events.push({ stopped })), q.stopAt);
    if (q.freeze) setTimeout(() => {
      const runs = freezableRuns();
      for (const r of runs) r.onFreeze?.();
      setTimeout(() => { for (const r of runs) r.onThaw?.(); }, q.freeze[1]);
    }, q.freeze[0]);
    try {
      return await logging(events, async () => {
        const over: Json = {};
        try {
          over.runs = await rc.runReviewChecks(q.checks, {
            cwd: q.cwd, timeoutMs: q.timeoutMs, signal: abort.signal, taskId: q.taskId, commit: "c1", treeSampleMs: 20, sampleTreeKB: async () => q.treeKB ?? null,
            onProgress: (run, i, total) => events.push({ progress: [run.name, i, total] }),
            onStep: (i, state) => events.push({ step: [i, state] }),
          });
        } catch (e) { over.interrupted = (e as Error).message; }
        return wire({ ...over, events, live: freezableRuns().length, peak: cardMemPeakGB(q.taskId ?? "") });
      });
    } finally { brakes._resetReviewChecksStop(); }
  }

  /** The two sides one after the other on their own copy of the folder: a round may write in it. */
  async function sameRounds(questions: Json[]): Promise<void> {
    const rust = await ask(questions.map((q, i) => ({ op: "round", cwd: q.make?.(`rust${i}`) ?? root, ...q, make: undefined })));
    for (const [i, q] of questions.entries()) {
      const bun = await bunRound({ cwd: q.make?.(`bun${i}`) ?? root, ...q });
      const plain = (r: Json) => JSON.parse(JSON.stringify(stable(r)).replaceAll(`rust${i}`, "side").replaceAll(`bun${i}`, "side")) as Json;
      expect({ i, r: plain(rust[i]) }).toEqual({ i, r: plain(bun) });
      expect(JSON.stringify(Object.keys(rust[i].runs?.[0] ?? {})), "the order of the keys").toBe(JSON.stringify(Object.keys(bun.runs?.[0] ?? {})));
    }
  }
  const c = (name: string, cmd: string) => ({ name, cmd });
  const acquired = "[slot] acquired gate: 3 s in the queue, the command starts now (run 0a1b2c)";

  test("outcomes, output and the environment", async () => {
    await sameRounds([
      { checks: [c("green", "echo out; echo err 1>&2"), c("silent", "true"), c("red", "printf 'è\\n(pass) x\\n'; exit 3"), c("never", "echo no")] },
      { checks: [c("env", "echo $CI/$NO_COLOR/$TOPICS_GATE_SLOTS/$TOPICS_TEST_TIME_SLACK; pwd; ps -o pgid= -p $$ | grep -q $$ && echo leader; cat")] },
      { checks: [c("unmeasured", "exit 97")] }, { checks: [c("killed", "kill -9 $$")] }, { checks: [c("term", "kill -TERM $$")] }, { checks: [] },
      { checks: [c("bytes", "printf '\\357\\273\\277a\\377b\\303'")] }, { checks: [c("gone", "true")], cwd: join(root, "gone") },
      { checks: [c("a", "true")], abortAt: 0 }, { checks: [c("weighed", "sleep 0.3")], taskId: "card", treeKB: 2_097_152 }, { checks: [c("weighed", "sleep 0.3")], treeKB: 2_097_152 },
    ]);
  }, 60_000);

  test("deadlines, slots, freezes and cancellations", async () => {
    await sameRounds([
      { checks: [c("late", "echo before; sleep 20"), c("never", "true")], timeoutMs: 700 },
      { checks: [c("orphan", "(sleep 20 &); sleep 20")], timeoutMs: 700 },
      { checks: [c("queued", `echo '[slot] waiting gate: x' 1>&2; sleep 1.2; echo '${acquired}' 1>&2; sleep 0.3`)], timeoutMs: 900 },
      { checks: [c("slot restarts the cap", `sleep 0.6; echo '${acquired}' 1>&2; sleep 0.6`)], timeoutMs: 900 },
      { checks: [c("slower", "echo '[slot] slower x2.5: load' 1>&2; sleep 1.2")], timeoutMs: 800 },
      { checks: [c("not slower", "echo '[slot] slower x1.0: load' 1>&2; sleep 20")], timeoutMs: 800 },
      { checks: [c("again", `echo '${acquired}' 1>&2; sleep 0.2; echo "[slot] waiting gate: x (run 0a1b2c, pid $$, group $$)" 1>&2; sleep 1.4; echo '${acquired}' 1>&2; sleep 0.2`)], timeoutMs: 900 },
      { checks: [c("another token", `echo '${acquired}' 1>&2; echo '[slot] waiting nested: x (run ffff, pid 1, group 1)' 1>&2; sleep 20`)], timeoutMs: 700 },
      { checks: [c("frozen", "sleep 1.2")], timeoutMs: 800, freeze: [200, 900] },
      { checks: [c("cancelled", "sleep 20"), c("never", "true")], abortAt: 400 },
      { checks: [c("shutdown", "sleep 20"), c("never", "true")], stopAt: 400, taskId: "card" },
    ]);
  }, 90_000);

  test("a worktree without its dependencies installs them first", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    // Not the real one: it only says it ran, and fails where it finds `broken`.
    writeFileSync(join(bin, "bun"), "#!/bin/sh\necho \"fake $* in ${PWD##*/}\"\n[ -f broken ] && exit 9\nmkdir -p node_modules\n");
    chmodSync(join(bin, "bun"), 0o755);
    const make = (extra: string[]) => (side: string) => {
      const dir = join(root, `install-${extra.length}-${side}`);
      mkdirSync(join(dir, "client"), { recursive: true });
      for (const f of ["package.json", "client/package.json", ...extra]) writeFileSync(join(dir, f), "{}");
      return dir;
    };
    const path = process.env.PATH;
    // A login shell rebuilds PATH: the commands name the folder themselves, the installs cannot.
    const home = process.env.HOME;
    const fakeHome = join(root, "home");
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(fakeHome, ".profile"), `PATH="${bin}:$PATH"; export PATH\n`);
    process.env.HOME = fakeHome;
    const shell = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOME: fakeHome } });
    const real = ask;
    const lines = createInterface({ input: shell.stdout });
    ask = (questions) => new Promise((done) => { lines.once("line", (l) => done(JSON.parse(l) as Json[])); shell.stdin.write(`${JSON.stringify(questions)}\n`); });
    try {
      await sameRounds([{ checks: [c("after", "ls -d node_modules client/node_modules")], make: make([]) }, { checks: [c("never", "true")], make: make(["client/broken"]) }, { checks: [], make: make(["a", "b"]) }]);
    } finally {
      ask = real;
      shell.stdin.end();
      process.env.HOME = home;
      process.env.PATH = path;
    }
  }, 60_000);
});
