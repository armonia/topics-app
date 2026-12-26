/**
 * The same inputs through Bun's code and through the Rust library (area
 * `agents`), error cases included. Build first:
 *   cargo build --release --manifest-path native/server-agents-around/Cargo.toml
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { gitEnv } from "../../tests/setup/bun-test-preload";

process.env.TZ = "UTC";

const DRIVER = process.env.TOPICS_AGENTS_DRIVER ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_agents.exe" : "driver_agents");
const server = "../../server";
const root = mkdtempSync(join(tmpdir(), "parity-agents-"));
const dirs = { bun: join(root, "bun"), rust: join(root, "rust") };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

let ask: (op: string, a?: unknown) => Promise<any>;
let stop = () => {};
beforeAll(() => {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-agents-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env } });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  ask = (op, a = {}) => new Promise<any>((done) => {
    waiting.push((line) => done(JSON.parse(line)));
    child.stdin!.write(`${JSON.stringify({ op, a })}\n`);
  });
  stop = () => { child.kill(); };
});
afterAll(() => { stop(); rmSync(root, { recursive: true, force: true }); });

/** A small seeded generator, so a red run can be repeated. */
let seed = 7;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
const pick = <T,>(list: T[]): T => list[rnd(list.length)]!;
const words = (bag: string[], max: number) => Array.from({ length: rnd(max) }, () => pick(bag)).join("");
/** A lone surrogate reaches disk and sockets as U+FFFD: both sides are compared as written. */
const wellFormed = (v: any): any => (typeof v === "string" ? v.toWellFormed() : Array.isArray(v) ? v.map(wellFormed) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wellFormed(x)])) : v);
const plain = (v: unknown) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

describe("subagent launch", () => {
  test("resolution, errors included", async () => {
    const { resolveSubagentLaunch } = await import(`${server}/lib/subagent-launch`);
    const { newestClaudeId } = await import(`${server}/providers/native/model-catalog`);
    const models = [undefined, "", "  ", "inherit", "sonnet", "opus", "fable", "haiku", "gpt-5", " opus ", 3];
    const efforts = [undefined, "", "low", "max", "turbo", null];
    const types = [undefined, "scout", "Scout", "worker", "delegate", "plain", "nope", ""];
    const profiles = [
      { name: "scout", model: null, effort: null, source: "user" },
      { name: "worker", model: "sonnet", effort: "low", source: "user" },
      { name: "delegate", model: "inherit", effort: "bogus", source: "project" },
      { name: "plain", model: "haiku", effort: null, source: "project" },
    ];
    const parents = [null, "", "claude-opus-5-6[1m]", "claude-sonnet-5-6", "opus[1m]", "OPUS[1M]", "gpt-5", "auto"];
    const prompts = [null, "list the files", "design the layout", "layout migration", "a LOGO and a Slide", "grafica e design", "designated owners", "ſlide ſtile"];
    for (let i = 0; i < 1500; i++) {
      const call: Record<string, unknown> = {};
      const m = pick(models), t = pick(types), e = pick(efforts);
      if (m !== undefined) call.model = m;
      if (t !== undefined) call.agentType = t;
      if (e !== undefined) call.effort = e;
      const list = rnd(5) === 0 ? [] : profiles;
      const parent = { model: pick(parents), effort: pick([null, "xhigh"]), belongsToTask: rnd(2) === 0 };
      const input = { prompt: pick(prompts), call, parent, taskSubagentModel: pick([null, "", "inherit", "opus", " haiku "]) };
      const expected = resolveSubagentLaunch({ ...input, profiles: new Map(list.map((p) => [p.name, { ...p, description: "", path: "" }])) });
      const got = await ask("launch", { ...input, profiles: list, newestSonnet: newestClaudeId("sonnet") });
      expect({ input, got }).toEqual({ input, got: plain(expected) });
    }
  });

  test("helpers", async () => {
    const m = await import(`${server}/lib/subagent-launch`);
    for (const text of ["", "scout", " Explore ", "delegate", "claude-opus-5-6", "claude-x.y[1m]", "claude-", "sonnet[1m]", "Haiku", "graphics", "visual identity and palette", "customer-facing styling", "designer designer", "\u212Aey logo"]) {
      expect(await ask("launch_helpers", { text })).toEqual([m.isTasteWork(text), m.isTasteWork(text, { strict: true }), m.isClaudeModel(text), m.isMechanicalAgentType(text), m.withDirectWorkPreamble("p", text)]);
    }
  });
});

describe("delegation and hooks", () => {
  test("policy text, hook script and counter", async () => {
    const m = await import(`${server}/lib/delegation-policy`);
    expect(await ask("policy")).toEqual([m.delegationPolicy(), m.delegationHookScript()]);
    const tracker = m.createDelegationTracker();
    const tools = ["Bash", "Read", "mcp__topics__run_command", "browser_eval", "mcp__topics__Bash", "Edit", "bash", "grep", "Write"];
    for (let i = 0; i < 600; i++) {
      const names = Array.from({ length: rnd(6) }, () => (rnd(60) === 0 ? pick(["spawn_agent", "Task", "Agent"]) : pick(tools)));
      const context = pick([0, 119_999, 120_000, 254_500, 300_499]);
      const text = tracker.observe(names, context);
      expect(await ask("observe", { tools: names, context })).toEqual([text, tracker.state()]);
    }
  });

  test("hook order", async () => {
    const m = await import(`${server}/lib/hook-order`);
    for (const firedAt of [null, "", "123", " 1700000000000 ", "17000000000000000", "9999999999999999", "1.5e12", 1_700_000_000_000, 1.5, -1, 0, 1_700_000_003_000, true, {}, "1700000001999"]) {
      expect(await ask("hook_time", { firedAt, arrivedAt: 1_700_000_000_000 })).toBe(m.hookEventTime(firedAt, 1_700_000_000_000));
    }
    for (const id of [null, "", "t1"]) expect(await ask("hook_key", { sid: "s", event: "Stop", id })).toBe(m.hookDedupKey("s", "Stop", id));
    const order = m.createHookOrder();
    for (let i = 0; i < 2000; i++) {
      const sid = `s${rnd(3)}`, at = rnd(50), id = pick([null, "", "a", "b", "c"]);
      if (rnd(8) === 0) { expect(await ask("hook_opened", { sid, at })).toBe(order.opened(sid, at)); continue; }
      const event = pick(["PreToolUse", "PostToolUse", "Stop"]);
      expect(await ask("hook_admit", { sid, event, id, at })).toBe(order.admit(sid, event, id, at));
    }
  });

  test("background bash records", async () => {
    const m = await import(`${server}/lib/background-bash-record`);
    const inputs = [null, "x", {}, { command: 3 }, { command: "  " }, { command: "bun test " }, { command: "sleep 1", run_in_background: true }, { command: "sleep 1", run_in_background: "true" }, { command: "ls" }];
    for (let i = 0; i < 1500; i++) {
      const sid = `bash-${rnd(3)}`, tool = pick(["Bash", "Bash", "Bash", "Read"]), input = pick(inputs), id = pick([null, "", "1", "2", "3"]);
      const op = rnd(9);
      if (op < 4) { m.noteBashToolCall(sid, tool, input, i, id); await ask("bash_note", { sid, tool, input, now: i, id }); }
      else if (op < 7) { m.endBashToolCall(sid, tool, input, id, i); await ask("bash_end", { sid, tool, input, now: i, id }); }
      else if (op === 7 && rnd(5) === 0) { m.forgetBashRecords(sid); await ask("bash_forget", { sid }); }
      expect(await ask("bash_read", { sid })).toEqual([m.backgroundBashFor(sid), m.foregroundBashFor(sid)]);
    }
  });

  test("births and the memory gate", async () => {
    const m = await import(`${server}/lib/subagent-births`);
    m._resetChildBirths();
    const real = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      for (let i = 0; i < 300; i++) {
        now += rnd(40_000);
        const parent = `p${rnd(2)}`, live = rnd(4), written = rnd(4);
        const room = pick([null, { admit: true, reason: "ok" }, { admit: false, reason: "tight" }, { admit: false, reason: "tight", needGB: 2.25, freeGB: 1.15 }, { admit: false, reason: "r", needGB: 1, freeGB: 2 }, { admit: true, reason: "", memoryUnknown: true }]);
        const db = { query: () => ({ get: () => ({ n: written }) }) };
        const expected = m.admitLocalChild(db as any, parent, live, room);
        expect(await ask("births_admit", { parent, live, written, room, now })).toBe(expected);
      }
    } finally { Date.now = real; }
  });
});

describe("seed, wake, small rules", () => {
  test("what the seed reads off a screen", async () => {
    const m = await import(`${server}/lib/subagent-seed`);
    const bag = ["a", "Z", " ", "\n", "\u00a0", "\ufeff", "\u0085", "╭─╮", "█", "\x1b[31;1m", "\x1b]0;t\x07", "\x1b(B", "\x1b", "❯", "1.", "2.", "Yes", "No, exit", "I trust this folder", "Enter to confirm", "? for shortcuts", "bypassing", "[Pasted text #1 +3 lines]", "è", "😀", "İ", "Σ "];
    for (let i = 0; i < 2000; i++) {
      const screen = words(bag, 14), prompt = words(bag, 8);
      const expected = [m.stripForEcho(screen), m.composerHoldsPrompt(screen, prompt), m.promptAsPaste(prompt), m.trustDialogShowing(screen), m.trustCursorOnYes(screen), m.trustDialogStep(screen)];
      expect({ screen, prompt, got: await ask("seed", { screen, prompt }) }).toEqual({ screen, prompt, got: expected });
    }
  });

  test("wake deadline, thinking, ranks, dead run", async () => {
    const { wakeDeadline } = await import(`${server}/lib/wake-window`);
    const { thinkingGenerationOf } = await import(`${server}/lib/thinking-generation`);
    const { claudeModeLoosens } = await import(`${server}/lib/agent-guard-rank`);
    const dead = await import(`${server}/lib/dead-run-note`);
    const w = { urgentMs: 1500, quietMs: 180_000, maxMs: 900_000 };
    for (let i = 0; i < 300; i++) {
      const entries = Array.from({ length: rnd(5) }, () => ({ at: rnd(1_500_000), urgent: rnd(3) === 0 }));
      expect(await ask("wake", { entries, w })).toBe(wakeDeadline(entries, w));
    }
    const models = ["", "gpt-5", "claude-3-7-sonnet-20250219", "claude-opus-4", "claude-opus-4-20250514", "claude-opus-4-1", "claude-sonnet-4-5-20250929", "claude-haiku-4-5", "claude-opus-4-6", "claude-sonnet-4-6[1m]", "claude-haiku-4-6", "claude-opus-4-7", "claude-opus-4-67", "claude-opus-4-123", "claude-opus-5-6", "claude-sonnet-20250514", "claude-fable-1", "claude-mythos", "CLAUDE-OPUS-4-5 ", "claude-", "claude-opus-", "claude-opus-123", "claude-x-4-5"];
    for (const model of models) expect([model, await ask("thinking", { model })]).toEqual([model, thinkingGenerationOf(model)]);
    const modes = ["", "plan", "default", "acceptEdits", "auto", "bypassPermissions", "zzz"];
    for (const was of modes) for (const now of modes) expect(await ask("rank", { was, now })).toBe(claudeModeLoosens(was, now));
    for (const status of [null, "", "in_progress", "review"]) expect(await ask("dead", { status })).toEqual([dead.shouldAnnounceResume(status), dead.DEAD_SESSION_NOTE]);
  });
});

describe("settings files", () => {
  test("engine settings, broken files included", async () => {
    const m = await import(`${server}/lib/agent-engine-settings`);
    const bodies = [null, "", "{ not json", "null", "[]", '{"agents":null}', '{"agents":[{"compactAtTokens":5}]}', '{"agents":{"a":{"compactAtTokens":200000.9},"b":{"compactAtTokens":0.5},"c":{"compactAtTokens":"9"},"d":null,"2":{"compactAtTokens":1},"1":{"compactAtTokens":1e300}}}'];
    for (const [i, body] of bodies.entries()) {
      const path = join(root, `engine-${i}.json`);
      if (body !== null) writeFileSync(path, body);
      for (const agent of [null, "a", "b", "1", "zz"]) {
        const settings = m.readAgentEngineSettings(path);
        const [got, cap] = await ask("engine", { path, agent });
        expect(JSON.stringify(got)).toBe(JSON.stringify(settings));
        expect(cap).toBe(m.compactAtTokensFor(agent, settings));
      }
    }
  });

  test("tools settings: read, write, one filter", async () => {
    const saved = process.env.APP_DATA_DIR;
    process.env.APP_DATA_DIR = dirs.bun;
    try {
      const m = await import(`${server}/lib/agent-tools-settings`);
      const same = async (got: unknown, expected: unknown) => {
        expect(got).toEqual(expected as any);
        expect(readFileSync(join(dirs.rust, "agent-tools.json"), "utf8")).toBe(readFileSync(join(dirs.bun, "agent-tools.json"), "utf8"));
      };
      expect(await ask("tools_read", { dir: dirs.rust })).toEqual(m.readAgentToolsSettings());
      for (const body of ["{ broken", "null", '{"extraMcpFiles":[" a","a","a",3,"  "],"agentFilters":[{"mode":"all"}]}']) {
        for (const d of Object.values(dirs)) writeFileSync(join(d, "agent-tools.json"), body);
        expect(await ask("tools_read", { dir: dirs.rust })).toEqual(m.readAgentToolsSettings());
      }
      for (const next of [{}, { extraSkillDirs: ["/x", "/x", " /y "] }, { parkedMcp: null, extraMcpFiles: "no" }, { agentFilters: { a: { mode: "selected", servers: ["s\u0001", "s"] }, b: { mode: "no" }, "3": { mode: "all" } } }, { agentFilters: null }, { agentFilters: {} }]) {
        await same(await ask("tools_write", { dir: dirs.rust, next }), m.writeAgentToolsSettings(next as any));
      }
      for (const filter of [{ mode: "all", servers: ["x"] }, { mode: "off", servers: [] }]) {
        await same(await ask("tools_filter", { dir: dirs.rust, agent: "main", filter }), m.writeAgentToolFilter("main", filter as any));
      }
    } finally {
      if (saved === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = saved;
    }
  });

  test("lessons block", async () => {
    const { lessonsBlock } = await import(`${server}/services/kickoff-lessons`);
    const long = "è".repeat(400);
    const bodies = [null, "", " \n\r\n ", "one\r\ntwo\u2028three\u0085four\vfive\fsix", "\ufeffbom", Array(20).fill("x").join("\n"), Array(10).fill(long).join("\n"), Array(9).fill("😀".repeat(200)).join("\n"), `${"a".repeat(299)}😀tail\n----------------------`];
    for (const [i, body] of bodies.entries()) {
      const dir = join(root, `lessons-${i}`);
      mkdirSync(dir, { recursive: true });
      if (body !== null) writeFileSync(join(dir, "lessons.md"), body);
      expect(await ask("lessons", { dir })).toEqual(wellFormed(lessonsBlock(dir)));
    }
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(root, "lessons.md"), Array.from({ length: 14 }, () => "y".repeat(rnd(5)) + "é€😀".repeat(rnd(40))).join("\n"));
      expect(await ask("lessons", { dir: root })).toEqual(wellFormed(lessonsBlock(root)));
    }
  });
});

describe("exit report", () => {
  test("every status, reason and language", async () => {
    const m = await import(`${server}/routes/subagent-exit`);
    const codes = ["api-error", "no-prompt", "no-transcript", "exit-code", "exited-mid-turn", "stopped-by-parent", "tab-closed", "reloaded", "machine-cut", "swept", "terminal-lost", "wait-expired", "future-code"];
    for (let i = 0; i < 600; i++) {
      const reason = rnd(6) === 0 ? undefined : { code: pick(codes), ...(rnd(2) ? { detail: pick(["", "boom"]) } : {}), ...(rnd(2) ? { exitCode: pick([null, 0, 137]) } : {}) };
      const info: any = {
        outcome: { status: pick(["completed", "failed", "stopped", "undelivered", "lost"]), text: pick(["", "  \n ", "done", " a\nb "]), ...(reason ? { reason } : {}) },
        childId: pick(["", "c1"]), name: "n \"q\"", parentSessionKey: "topic:x", exitCode: 0,
        ...(rnd(2) ? { branch: pick([null, "", "feat/x"]) } : {}),
        ...(rnd(2) ? { turn: pick([null, 3]), model: "m", agentType: null, durationMs: 12, cwd: "/w" } : {}),
        ...(rnd(4) === 0 ? { stoppedByParent: true } : {}),
      };
      const language = pick(["it", "en"]) as "it" | "en";
      const got = await ask("exit", { info, language });
      expect(got).toEqual([m.formatSubAgentExitMessage(info, language), plain(m.subAgentResultOf(info))]);
    }
  });
});

describe("services", () => {
  test("nudge gate", async () => {
    const m = await import(`${server}/services/nudge-gate`);
    const texts = ["", "  ", "Your turn was  interrupted", "your TURN was interrupted", "altro\u00a0è 😀", "x".repeat(500)];
    let claim: any = null;
    let now = Date.parse("2026-11-01T10:00:00Z");
    for (let i = 0; i < 400; i++) {
      now += pick([-1000, 0, 5_000, 119_999, 120_000]);
      const args = { text: pick(texts), claim: rnd(8) === 0 ? null : claim, now: rnd(2) ? now : new Date(now).toISOString(), taskId: pick([undefined, "t-1"]), ...(rnd(5) === 0 ? { windowMs: 10_000 } : {}) };
      const expected = m.gateNudge(args);
      expect(await ask("nudge", args)).toEqual(plain(expected));
      claim = expected.claim;
    }
  });

  test("night mode", async () => {
    const m = await import(`${server}/services/night-mode`);
    const base = Date.parse("2026-03-10T00:00:00Z");
    for (let i = 0; i < 500; i++) {
      const a = {
        enabled: rnd(6) !== 0,
        untilHHMM: pick([null, "", "10:00", " 7:05 ", "24:00", "7:5", "ab", "23:59", "00:00"]),
        now: base + rnd(48) * 1_800_000,
        load1: pick([0, 1.45, 6, 12.25, 17.999, 18, 30.05]),
        cores: pick([0, 1, 12]),
        busySessions: pick([0, 0, 1, 3]),
        maxLoadPerCore: pick([undefined, 0.25, 1.5]),
        startedAt: pick([undefined, base, base + 43_200_000]),
      };
      const d = m.decideNight({ ...a, now: new Date(a.now), startedAt: a.startedAt === undefined ? undefined : new Date(a.startedAt) });
      expect({ a, got: await ask("night", a) }).toEqual({ a, got: [d.action, (d as any).reason ?? null, m.parseHHMM(a.untilHHMM)] });
    }
  });

  test("wake breaker and probe, file included", async () => {
    const m = await import(`${server}/services/wake-breaker`);
    let now = 1_000_000, beat = 0;
    const files = { bun: join(dirs.bun, "state", "node-breakers.json"), rust: join(dirs.rust, "state", "node-breakers.json") };
    const fresh = () => {
      const live = () => (beat > 0 ? beat : null);
      const wake = m.createWakeBreaker("wake", () => now, live);
      const hang = m.createWakeBreaker("hang", () => now);
      const probe = m.createWakeProbe(() => now);
      probe.useLiveness(live);
      wake.persistTo(files.bun); hang.persistTo(files.bun); probe.persistTo(files.bun);
      return { wake, hang, probe };
    };
    let b = fresh();
    await ask("clock", { now });
    await ask("breaker_setup", { path: files.rust });
    for (let i = 0; i < 800; i++) {
      now += pick([1_000, 60_000, 900_000, 3_600_000]);
      beat = pick([0, 0, now - 1_000, now - 90_000, now - 600_000]);
      await ask("clock", { now });
      if (rnd(40) === 0) { b = fresh(); await ask("breaker_setup", { path: files.rust }); }
      const machine = `m${rnd(2)}`;
      const op = pick(["failure", "failure", "hang", "success", "begin", "settle", "read"]);
      if (op === "failure") b.wake.failure(machine);
      if (op === "hang") b.hang.failure(machine);
      if (op === "success") b.wake.success(machine);
      if (op === "begin") b.probe.begin(machine);
      if (op === "settle") b.probe.settle(machine);
      const expected = [b.wake.isOpen(machine), b.wake.openUntil(machine), b.wake.hasFailed(machine), b.wake.alive(machine), b.wake.isOpen(machine) || b.hang.isOpen(machine), b.probe.due(machine), b.probe.nextAt(machine), b.probe.lastAt(machine)];
      expect({ i, op, got: await ask("breaker", { do: op, machine, beat }) }).toEqual({ i, op, got: expected });
      if (existsSync(files.bun)) expect(readFileSync(files.rust, "utf8")).toBe(readFileSync(files.bun, "utf8"));
    }
    for (const body of ["not json", "[1]", "null", '{"wake":{"m0":null,"m1":{"fails":"2"}},"probe":"x","other":1.5}', '{"wake":{"m0":{"fails":3,"openUntil":9e15}}}']) {
      for (const f of Object.values(files)) writeFileSync(f, body);
      b = fresh();
      await ask("breaker_setup", { path: files.rust });
      for (const machine of ["m0", "m1"]) {
        b.wake.failure(machine);
        const expected = [b.wake.isOpen(machine), b.wake.openUntil(machine), b.wake.hasFailed(machine), b.wake.alive(machine), b.wake.isOpen(machine) || b.hang.isOpen(machine), b.probe.due(machine), b.probe.nextAt(machine), b.probe.lastAt(machine)];
        expect(await ask("breaker", { do: "failure", machine, beat })).toEqual(expected);
      }
      expect(readFileSync(files.rust, "utf8")).toBe(readFileSync(files.bun, "utf8"));
    }
    for (const baseUrl of [null, "", "http://node", "http://cloud"]) {
      for (const at of [null, "", "nope", "2026-11-01T10:00:00.123Z", "2026-11-01 10:00:00", "2026-11-01", "2026-11-01T10:00:00+02:00", "2026-13-01T00:00:00Z"]) {
        expect([at, await ask("own_beat", { baseUrl, at })]).toEqual([at, m.nodeOwnBeat({ baseUrl, lastHeartbeatAt: at }, (u: string) => u.includes("cloud"))]);
      }
    }
  });

  test("reasoning target", async () => {
    const { closeDatabase, getDatabase, initDatabase } = await import(`${server}/db`);
    const { updateAppSettings } = await import(`${server}/services/app-settings`);
    const { resolveReasoningTarget } = await import(`${server}/reasoning-translation/default`);
    const db = join(root, "reasoning");
    const migrations = join(db, "server", "db", "migrations");
    mkdirSync(migrations, { recursive: true });
    const real = join(import.meta.dir, server, "db/migrations");
    for (const f of readdirSync(real)) writeFileSync(join(migrations, f), readFileSync(join(real, f)));
    const saved = process.env.TOPICS_DATA_DIR;
    process.env.TOPICS_DATA_DIR = db;
    initDatabase(db);
    try {
      for (const output of [null, "auto", "it", "en"]) {
        updateAppSettings({ outputLanguage: output });
        for (const ui of [null, "", "nope", "null", "{}", '{"language":" EN "}', '{"language":"klingon"}', '{"language":3}', '{"language":"it"}']) {
          getDatabase().prepare("DELETE FROM ui_state WHERE key = 'settings'").run();
          if (ui !== null) getDatabase().prepare("INSERT INTO ui_state (key, value, updated_at) VALUES ('settings', ?, '')").run(ui);
          expect([output, ui, await ask("reasoning", { output, ui })]).toEqual([output, ui, resolveReasoningTarget()]);
        }
      }
    } finally {
      closeDatabase();
      if (saved === undefined) delete process.env.TOPICS_DATA_DIR; else process.env.TOPICS_DATA_DIR = saved;
    }
  });
});

describe("transcripts and git", () => {
  test("tail windows", async () => {
    const { readTailWindow } = await import(`${server}/lib/jsonl-tail-window`);
    const path = join(root, "tail.jsonl");
    for (let i = 0; i < 400; i++) {
      writeFileSync(path, words(["a", "è", "😀", "\n", "\n", "bbbbbbbb", "\r"], 30));
      const size = Math.max(0, statSync(path).size + pick([-3, 0, 0, 5]));
      const from = rnd(size + 1), window = 1 + rnd(12), cap = pick([8, 16, 1000]);
      let skipped: number | null = null;
      const fh = await open(path, "r");
      const w = await readTailWindow(fh, from, size, { windowBytes: window, hardCapBytes: cap, onSkip: (n: number) => { skipped = n; } });
      await fh.close();
      expect(await ask("tail", { path, from, size, window, cap })).toEqual({ ...w, skipped });
    }
  });

  test("line folder, cut and broken characters included", async () => {
    const { createLineFolder } = await import(`${server}/lib/ndjson-lines`);
    const pieces = [[97], [10], [10], [0xc3], [0xa8], [0xf0, 0x9f], [0x98, 0x80], [0xff], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xc0], [123, 125]];
    for (let round = 0; round < 60; round++) {
      let lines: unknown[] = [];
      const folder = createLineFolder((l: string, e: number, s: number) => lines.push([l, e, s]), round);
      await ask("fold_new", { at: round });
      for (let i = 0; i < 25; i++) {
        if (rnd(15) === 0) { folder.reset(i * 10); await ask("fold_reset", { at: i * 10 }); }
        const chunk = Buffer.from(Array.from({ length: rnd(5) }, () => pick(pieces)).flat());
        lines = [];
        folder(chunk);
        expect({ round, i, got: await ask("fold", { chunk: chunk.toString("base64") }) }).toEqual({ round, i, got: lines });
      }
    }
  });

  test("migration: summary, lookup and the first turn", async () => {
    const m = await import(`${server}/lib/subagent-migration`);
    const row = (type: string, content: unknown) => JSON.stringify({ type, message: { content } });
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const lines = [row("user", "do it"), row("user", [{ type: "text", text: "a" }, { type: "tool_use" }, { type: "text", text: 4 }, { type: "text" }, { type: "text", text: { x: 1 } }]), row("assistant", " done "), row("assistant", ""), row("system", "s"), "{ broken", "3", '"s"', "[]", '{"type":"user","message":null}', '{"type":"assistant","message":{"content":"\\ud800 cut"}}', "  "];
    const threw = (jsonl: string) => { try { return m.cliTranscriptSummary(jsonl); } catch { return "threw"; } };
    for (let i = 0; i < 300; i++) {
      const jsonl = Array.from({ length: rnd(6) }, () => (rnd(30) === 0 ? "null" : pick(lines))).join("\n");
      expect([jsonl, await ask("summary", { jsonl })]).toEqual([jsonl, wellFormed(plain(threw(jsonl)))]);
    }
    const home = join(root, "projects-home");
    const projects = join(home, ".claude", "projects");
    mkdirSync(join(projects, "one"), { recursive: true });
    const file = join(projects, "one", `${id}.jsonl`);
    for (const claude of [id, "short", null, id.replace("0", "z")]) {
      expect(await ask("find_transcript", { id: claude ?? "", dir: projects })).toBe(m.findCliTranscript(claude ?? "", projects));
    }
    const bodies = [`${row("user", "t".repeat(7000))}\n${row("assistant", "r".repeat(3999) + "😀end")}`, `${row("user", "first")}\n${"x".repeat(900_000)}\n${row("assistant", "last")}`, `${row("assistant", "early")}\n${"é".repeat(500_000)}`, "null\n" + row("user", "u"), ""];
    // `homedir()` is read once: the first turn is compared on `migratedChildPrompt` fed by what Bun itself reads.
    for (const body of bodies) {
      writeFileSync(file, body);
      const read = (start: number, length: number) => readFileSync(file).subarray(start, start + length).toString("utf8");
      const size = statSync(file).size;
      let summary: any = { task: null, lastReport: null };
      try {
        if (size <= 786_432) summary = m.cliTranscriptSummary(read(0, size));
        else {
          const h = m.cliTranscriptSummary(read(0, 262_144)), t = m.cliTranscriptSummary(read(size - 524_288, 524_288));
          summary = { task: h.task, lastReport: t.lastReport ?? h.lastReport };
        }
      } catch {}
      for (const snippet of [null, "", "snippet"]) {
        const expected = m.migratedChildPrompt({ name: "arte", ...summary, transcriptPath: file, promptSnippet: snippet, newInput: "go" });
        expect(await ask("migrated", { name: "arte", claudeSessionId: id, promptSnippet: snippet, newInput: "go", dir: projects })).toBe(expected.toWellFormed());
      }
    }
    for (const claudeSessionId of [null, "nope"]) {
      expect(await ask("migrated", { name: "n", claudeSessionId, promptSnippet: "p", newInput: "i", dir: projects })).toBe(await m.migratedChildPromptFor({ name: "n", claudeSessionId, promptSnippet: "p" }, "i"));
    }
  });

  test("snapshot and adopt on a real repository", async () => {
    const m = await import(`${server}/lib/subagent-bundle`);
    const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: gitEnv() });
    const make = (name: string) => {
      const repo = join(root, name);
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      return repo;
    };
    const empty = make("empty");
    expect(await m.snapshotParentAsBundle({ repoPath: empty, snapshotBranch: "snap" })).toBeNull();
    expect(await ask("snapshot", { repo: empty, branch: "snap" })).toBeNull();
    const repo = make("repo");
    writeFileSync(join(repo, "a"), "1\n");
    writeFileSync(join(repo, ".gitignore"), "ignored\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "one");
    appendFileSync(join(repo, "a"), "2\n");
    writeFileSync(join(repo, "new"), "n\n");
    writeFileSync(join(repo, "ignored"), "i\n");
    git(repo, "branch", "taken");
    const status = () => git(repo, "status", "--porcelain").stdout + git(repo, "for-each-ref").stdout;
    const before = status();
    const tree = (bytes: Uint8Array) => {
      const bundle = join(root, "b.bundle");
      writeFileSync(bundle, bytes);
      git(repo, "fetch", "-q", bundle, "snap");
      return git(repo, "ls-tree", "-r", "FETCH_HEAD").stdout;
    };
    for (const branch of ["taken", "bad..name", ""]) {
      expect(await m.snapshotParentAsBundle({ repoPath: repo, snapshotBranch: branch })).toBeNull();
      expect(await ask("snapshot", { repo, branch })).toBeNull();
    }
    const bunTree = tree((await m.snapshotParentAsBundle({ repoPath: repo, snapshotBranch: "snap" }))!);
    const rustTree = tree(Buffer.from(await ask("snapshot", { repo, branch: "snap" }), "base64"));
    expect(rustTree).toBe(bunTree);
    expect(status()).toBe(before);

    const adopt = async (branch: string) => {
      const refs = git(repo, "for-each-ref").stdout;
      const expected = await m.adoptCarriedBranch({ repoPath: repo, branch });
      const after = git(repo, "for-each-ref").stdout;
      // Back to where it was, then the same call on the Rust side.
      for (const line of after.split("\n").filter(Boolean)) if (!refs.includes(line)) {
        const ref = line.split("\t")[1]!;
        const old = refs.split("\n").find((l) => l.endsWith(`\t${ref}`))?.split(" ")[0];
        if (old) git(repo, "update-ref", ref, old); else git(repo, "update-ref", "-d", ref);
      }
      expect(await ask("adopt", { repo, branch })).toEqual(plain(expected));
      expect(git(repo, "for-each-ref").stdout).toBe(after);
    };
    const head = git(repo, "rev-parse", "HEAD").stdout.trim();
    const tip = git(repo, "commit-tree", "HEAD^{tree}", "-p", head, "-m", "child").stdout.trim();
    const other = git(repo, "commit-tree", "HEAD^{tree}", "-p", head, "-m", "parent").stdout.trim();
    for (const b of ["main", "fresh", "ahead", "diverged"]) git(repo, "update-ref", `refs/topics/carried/${b}`, tip);
    git(repo, "update-ref", "refs/heads/ahead", head);
    git(repo, "update-ref", "refs/heads/diverged", other);
    for (const b of ["bad..name", "missing", "main", "fresh", "ahead", "diverged"]) await adopt(b);
  });
});
