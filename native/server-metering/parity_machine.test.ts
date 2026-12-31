/**
 * The machine area of the Rust metering crate against Bun, on the same inputs:
 * machine budget and freeze, disk and index budgets, session and node tokens,
 * job quota, governor, card prices, dispatcher ledger, limit resume, quota
 * sweep and fleet reading.
 *
 *   cargo build --release --manifest-path native/server-metering/Cargo.toml
 *   bun test ./native/server-metering/parity_machine.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import * as machine from "../../shared/machine-budget";
import { isCiEvidenceCheck } from "../../shared/board-contract";
import { diskBudgetConfig, evaluateDiskBudget } from "../../scripts/lib/retention/disk-budget";
import { indexNearLimit, indexUsagePercent } from "../../server/memory/index-budget";
import * as tokens from "../../scripts/lib/bridge/session-token";
import * as nodeTokens from "../../server/services/node-client-token";
import * as quota from "../../server/services/agent-job-quota";
import { topicSessionKeyMatchesSql } from "../../server/services/agent-census";
import * as worktree from "../../server/services/worktree-for-agent";
import { readGlobalCap, sizingDispatchCap, structuralDispatchCapacity } from "../../server/services/dispatch-capacity";
import { resolveAgentRuntime } from "../../server/services/app-settings";
import * as governor from "../../server/services/budget-governor";
import { machineBudgetMessage } from "../../server/services/dispatch-budget-message";
import { cardWeightOf, createCardPrices } from "../../server/services/dispatch-card-price";
import { boardHasNoLocalChecks, reservationForRuntime } from "../../server/services/dispatch-no-check-exemption";
import { createUsageLedger } from "../../server/services/task-dispatcher-usage";
import * as spendCap from "../../server/services/task-dispatcher-spend-cap";
import * as blockSignal from "../../server/services/dispatch-block-signal";
import * as stopReason from "../../server/providers/stop-reason";
import * as dispatchSupport from "../../server/services/task-dispatcher-support";
import * as limit from "../../server/services/external-limit-resume";
import { parseClaudeUsageLimit } from "../../server/providers/claude/usage-limit";
import { runProjectQuotaPauseSweep } from "../../server/services/project-quota-sweep";
import * as pause from "../../server/services/project-pause";
import * as projectLimit from "../../server/usage/project-limit";
import * as fleet from "../../scripts/lib/usage/fleet-usage";
import * as fleetSummary from "../../scripts/lib/usage/fleet-summary";
import * as cores from "../../scripts/lib/usage/machine-cores";
import { startDriver } from "./driver";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-machine-")));
const driver = startDriver();
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const rust = <T = any>(op: string, args: unknown) => driver.call<T>(`machine.${op}`, args);
/** What JSON keeps: `undefined` fields go away. */
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null));
const fresh = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

let seed = 7;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

describe("machine budget", () => {
  const sample = () => ({
    cores: pick([0, 1, 4, 8, 10, 64]), totalMemGB: pick([0, 8, 16, 36.5]), ourCoreUnits: pick([-1, 0, 0.25, 2.75, 7, 20]),
    otherCoreUnits: pick([null, -2, 0, 3.5, 30]), ourMemGB: pick([0, 3.25, 12, 40]), availableMemGB: pick([null, -1, 0, 4.25, 20]),
    running: pick([0, 1, 5]), ...(random() < 0.5 ? { reservedCoreUnits: pick([0, 1, 4.5]), reservedMemGB: pick([0, 2, 9]) } : {}),
  });

  test("share, budget, verdict and its sentence on 600 random samples", async () => {
    for (const setting of [undefined, null, 0, 0.05, 0.42, 1, 7, "0.5"]) {
      expect(await rust<number>("share", { setting })).toBe(machine.budgetShare({ budgetShare: setting as number }));
    }
    for (let i = 0; i < 600; i++) {
      const s = sample();
      const share = pick([0.1, 0.25, 0.6, 0.95]);
      const cost = { coreUnits: pick([-1, 0, 0.5, 1.5, 4]), memGB: pick([0, 0.25, 4, 6]) };
      const previous = pick(["admitting", "holding"] as const);
      const mem = pick([undefined, { ourMemGB: 12.25, usableMemGB: 9.75 }, { ourMemGB: 1.05, usableMemGB: 9.6, reservedMemGB: 4.5, reservedCards: 2 }, { ourMemGB: 0.25, usableMemGB: 0.35, reservedCards: 0 }]);
      expect(await rust("budget", { sample: s, share })).toEqual(wire(machine.machineBudget(s, share)));
      const verdict = machine.admissionVerdict(s, share, cost, previous);
      const got = await rust("verdict", { sample: s, share, cost, previous, mem });
      expect(got.verdict).toEqual(wire(verdict));
      expect(got.message).toBe(machineBudgetMessage(verdict as never, s.cores, share, mem));
    }
  });

  test("median cost and reservation", async () => {
    for (const list of [[], [1], [9, 1, 5], [4.5, 5.5], [-1, 2, 3, 100], [6, 6, 6, 6]]) {
      expect(await rust("cost", { list })).toEqual([machine.estimatedAgentCost(list), machine.estimatedAgentMemCost(list)]);
    }
    const at = [0, 50_000, 100_000, 130_000];
    for (const now of [0, 89_999, 140_000, 400_000]) {
      expect(await rust("reserved", { at, cost: { coreUnits: 1.5, memGB: -2 }, now })).toEqual(wire(machine.reservedCost(at, { coreUnits: 1.5, memGB: -2 }, now)));
    }
  });

  test("freeze and thaw, 40 sequences", async () => {
    for (let run = 0; run < 40; run++) {
      let state: machine.FreezeState = machine.EMPTY_FREEZE_STATE;
      let at = 0;
      const all = ["a", "b", "c", "d"].map((id, i) => ({ id, kind: pick(["check", "agent-command", "agent"] as const), startedAt: (i * 7) % 5 }));
      for (let step = 0; step < 30; step++) {
        at += pick([0, 4000, 12000]);
        const targets = all.filter(() => random() < 0.85);
        const input = { used: pick([1, 5, 9, 12]), budget: pick([0, 8]), targets, ...(random() < 0.9 ? { at } : {}) };
        const plan = machine.freezePlan(input, state);
        expect(await rust("freeze", { input, state })).toEqual(wire(plan));
        state = plan.state;
      }
    }
  });
});

describe("disk and memory index budgets", () => {
  test("configuration from the environment, verdicts, growth", async () => {
    const names = ["agents", "media", "db-backups", "My Folder!", "_x_", "straße", "other"];
    const envs: Record<string, string>[] = [
      {}, { TOPICS_DISK_RATIO_CAP: "1.5", TOPICS_DISK_CAP_MY_FOLDER: "100", TOPICS_DISK_CAP_AGENTS: "" },
      { TOPICS_DISK_RATIO_CAP: "-2", TOPICS_DISK_CAP_MEDIA: "-1", TOPICS_DISK_CAP_X: "0x10" },
      { TOPICS_DISK_RATIO_CAP: "abc", TOPICS_DISK_CAP_STRASSE: " 2e3 ", TOPICS_DISK_CAP_OTHER: "Infinity", TOPICS_DISK_CAP_DB_BACKUPS: "0" },
      { TOPICS_DISK_RATIO_CAP: " ", TOPICS_DISK_CAP_AGENTS: "inf", TOPICS_DISK_CAP_MEDIA: "nan" },
    ];
    const folders = names.map((name, i) => ({ name, bytes: i * 1_500_000_000 }));
    const previous = { agents: { at: 0, bytes: 10 }, media: { at: 86_399_000 * 2, bytes: 5 }, other: { at: 86_400_000 * 2 - 1000, bytes: 1 } };
    for (const env of envs) {
      const config = diskBudgetConfig(env, names);
      expect(await rust("disk.config", { env, names })).toEqual(wire(config));
      for (const db of [0, 1000, 5e9]) {
        const args = { db, folders, config, previous, now: 86_400_000 * 2 };
        expect(await rust("disk.eval", args)).toEqual(wire(evaluateDiskBudget(db, folders, config, previous, args.now)));
      }
    }
  });

  test("index usage", async () => {
    for (const index of [null, { chars: 0, lines: 0 }, { chars: 15_000, lines: 1 }, { chars: 15_001, lines: 1 }, { chars: 10, lines: 121 }, { chars: 26_125, lines: 3 }]) {
      const store = { index: index ?? undefined } as never;
      expect(await rust("index", { index })).toEqual([indexUsagePercent(store), indexNearLimit(store)]);
    }
  });
});

describe("session and node tokens", () => {
  const keys = ["agent:main:abc", "", "città / ☂ 100%", "a b+c&d=e", "~!*'()-_."];
  const request = (headers: Record<string, string>) => new Request("http://x/", { headers });

  test("a key file written by Bun signs the same in Rust, and the other way", async () => {
    for (const writer of ["bun", "rust"]) {
      const home = join(root, `tokens-${writer}`);
      tokens.resetSessionSigningCache();
      if (writer === "bun") tokens.mintSessionToken(home, "seed");
      else expect((await rust("token.mint", { home, key: "seed" })).value).toMatch(/^[0-9a-f]{64}$/);
      tokens.resetSessionSigningCache();
      expect(statSync(join(home, "session-signing.key")).mode & 0o777).toBe(0o600);
      for (const key of keys) {
        const token = tokens.mintSessionToken(home, key);
        expect((await rust("token.mint", { home, key })).value).toBe(token);
        expect(await rust("token.path", { home, key })).toBe(tokens.sessionTokenPath(home, key));
        if (writer === "bun") tokens.issueSessionTokenFile(home, key);
        else await rust("token.issue", { home, key });
        expect(tokens.readSessionToken(home, key)).toBe(token);
        expect(await rust("token.read", { home, key })).toBe(token);
        expect(statSync(tokens.sessionTokenPath(home, key)).mode & 0o777).toBe(0o600);
      }
    }
  });

  test("proof, headers and the claimed key, bad input included", async () => {
    const home = fresh("proof");
    const good = tokens.mintSessionToken(home, "k");
    for (const presented of [null, "", "  ", good, ` ${good.toUpperCase()} `, "0".repeat(64), "zz", good.slice(1), `${good}0`]) {
      const req = request(presented === null ? {} : { [tokens.SESSION_TOKEN_HEADER]: presented });
      expect((await rust("token.proof", { home, key: "k", presented: req.headers.get(tokens.SESSION_TOKEN_HEADER) })).value).toBe(tokens.sessionProof(req, home, "k"));
    }
    for (const key of keys) expect(await rust("token.headers", { token: "t", key })).toEqual(tokens.sessionHeaders("t", key));
    for (const raw of [null, "", "  ", "a%20b", "%", "%4", "%zz", "%+1", "%C3%A0", "%C3", "%ED%A0%80", "plain+x"]) {
      const req = request(raw === null ? {} : { [tokens.SESSION_KEY_HEADER]: raw });
      expect(await rust("token.claimed", { raw: req.headers.get(tokens.SESSION_KEY_HEADER) })).toBe(tokens.claimedSessionKey(req));
    }
    expect(await rust("token.read", { home, key: "never" })).toBeNull();
  });

  test("node token files", async () => {
    const dirs = { bun: fresh("node-bun"), rust: fresh("node-rust") };
    const attempt = (fn: () => unknown) => {
      try { return { value: wire(fn() ?? null) }; } catch (e) { return { error: (e as Error).message }; }
    };
    const calls: [string, string, string?, string?][] = [
      ["read", "m1"], ["write", "m1", "", "abcdefghijklmnop.q-r_s"], ["read", "m1"], ["write", "../x", "", "t"], ["read", "a b"],
      ["write", "m2", "", "short"], ["read", "m2"], ["writeDelegated", "m1", "c1", "A".repeat(20)], ["readDelegated", "m1", "c1"],
      ["removeDelegated", "m1", "c1"], ["removeDelegated", "m1", "c1"], ["readDelegated", "m1", "c1"], ["readDelegated", "m1", "c/1"],
    ];
    for (const [what, machineId, capability = "", token = ""] of calls) {
      const d = dirs.bun;
      const bun = attempt(() => what === "read" ? nodeTokens.readNodeToken(d, machineId)
        : what === "write" ? nodeTokens.writeNodeToken(d, machineId, token)
        : what === "readDelegated" ? nodeTokens.readDelegatedNodeToken(d, machineId, capability)
        : what === "writeDelegated" ? nodeTokens.writeDelegatedNodeToken(d, machineId, capability, token)
        : nodeTokens.removeDelegatedNodeToken(d, machineId, capability));
      const got = await rust("node", { what, dir: dirs.rust, machine: machineId, capability, token });
      expect(JSON.stringify(got).replaceAll(dirs.rust, "D")).toBe(JSON.stringify(bun).replaceAll(dirs.bun, "D"));
    }
  });
});

describe("job quota", () => {
  test("the number and its environment", async () => {
    for (const c of [0, 1, 2, 8, 10.9, -3]) for (const cap of [0, 1, 3, 2.5, 12]) for (const weight of [null, "light", "heavy"] as const) for (const peers of [null, 0, 1, 2.9, 40]) {
      const jobs = quota.computeJobQuota({ cores: c, cap, weight: weight as never, peers });
      expect(await rust("quota.compute", { cores: c, cap, weight, peers })).toEqual({ jobs, env: quota.jobQuotaEnv(jobs) });
    }
  });

  test("shim script", async () => {
    expect(await rust("quota.shim", { file: "/tmp/a'b/jobs", real: "/usr/bin/cargo" })).toBe(quota.quotaShimScript("/tmp/a'b/jobs", "/usr/bin/cargo"));
  });

  const schema = (db: Database) => {
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT)");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT, status TEXT, dispatch_state TEXT, archived INTEGER DEFAULT 0, dispatch_weight TEXT)");
    db.run("CREATE TABLE task_attempts (id INTEGER PRIMARY KEY, task_id TEXT, topic_id TEXT, state TEXT)");
    db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, auto_dispatch INTEGER)");
    db.run("CREATE TABLE terminal_sessions (status TEXT, parent_session_key TEXT)");
    db.run("CREATE TABLE board_settings (project_id TEXT, max_agents INTEGER, max_agents_auto INTEGER, max_agents_mode TEXT, machine_budget_share REAL)");
  };

  test("binding, live count, launch environment, live file and sweep on one database", async () => {
    const path = join(root, "quota.db");
    const db = new Database(path);
    schema(db);
    for (const [id, key] of [["t1", "agent:one"], ["t2", "agent:two / b"], ["t3", "agent:three"], ["t4", "free"], ["t5", "old"], ["t6", "term"]]) db.run("INSERT INTO topics VALUES (?, ?)", [id!, key!]);
    db.run("INSERT INTO tasks VALUES ('k1','t1','in_progress','working',0,'heavy'), ('k2',NULL,'in_progress','starting',0,'weird'), ('k3','t5','done','working',0,NULL)");
    db.run("INSERT INTO task_attempts (task_id, topic_id, state) VALUES ('k2','t2','running'), ('k2','t3','running')");
    db.run("INSERT INTO terminal_sessions VALUES ('active', 'topic:t6')");
    const bunRoot = fresh("channels-bun"), rustRoot = fresh("channels-rust"), tool = fresh("toolchain");
    for (const name of ["cargo", "make"]) writeFileSync(join(tool, name), "#!/bin/sh\n", { mode: 0o755 });
    const previousRoot = process.env.TOPICS_JOB_QUOTA_DIR;
    process.env.TOPICS_JOB_QUOTA_DIR = bunRoot;
    const spy = spyOn(worktree, "worktreeCargoEnv").mockImplementation(((_: unknown, key: string) => ({ CARGO_TARGET_DIR: `/shared-target/${key}` })) as never);
    quota._resetJobQuotaState();
    const cap = sizingDispatchCap(readGlobalCap(db), structuralDispatchCapacity(resolveAgentRuntime() === "cli"));
    const args = (what: string, key: string, more: object = {}) =>
      ({ what, key, db: path, root: rustRoot, terminalSql: topicSessionKeyMatchesSql("ts.parent_session_key", "t.id"), cores: os.cpus().length, cap, home: root, userHome: os.homedir(), ...more });
    const norm = (v: unknown) => JSON.stringify(v).replaceAll(bunRoot, "R").replaceAll(rustRoot, "R");
    try {
      for (const key of ["", "agent:one", "agent:two / b", "agent:three", "free", "old", "missing"]) {
        const got = await rust("quota", args("read", key));
        expect(got.binding).toEqual(quota.readDispatchBinding(db, key));
        expect(got.count).toBe(quota.countLiveDispatchedAgents(db));
        expect(got.live).toEqual(quota.liveDispatchedSessions(db));
        expect(got.env).toEqual(quota.resolveJobQuotaEnv(db, key));
      }
      for (const key of ["agent:two / b", "free"]) {
        const env: Record<string, string> = { PATH: tool, KEEP: "1" };
        const jobs = quota.applyJobQuota(db, key, env);
        const got = await rust("quota", args("apply", key, { env: { PATH: tool, KEEP: "1" }, path: "" }));
        expect(got.jobs).toBe(jobs);
        expect(norm(Object.entries(got.env).sort())).toBe(norm(Object.entries(env).sort()));
        expect(got.live).toBe(jobs === null ? null : quota.readLiveQuota(key));
      }
      // `build.jobs` of the launch CARGO_HOME caps both twins alike.
      const cargoHome = fresh("cargo-home");
      writeFileSync(join(cargoHome, "config.toml"), "[build]\njobs = 1\n");
      const capped: Record<string, string> = { PATH: tool, CARGO_HOME: cargoHome };
      quota.applyJobQuota(db, "agent:two / b", capped);
      const rustCapped = await rust("quota", args("apply", "agent:two / b", { env: { PATH: tool, CARGO_HOME: cargoHome }, path: "" }));
      expect(rustCapped.env.CARGO_BUILD_JOBS).toBe("1");
      expect(capped.CARGO_BUILD_JOBS).toBe("1");
      const shimOf = (r: string) => readFileSync(join(r, "agent-two-b", "bin", "cargo"), "utf8").replaceAll(r, "R");
      expect(shimOf(rustRoot)).toBe(shimOf(bunRoot));

      // Sweep: a stale channel goes, a done card's one too, a terminal's and a live one stay.
      for (const r of [bunRoot, rustRoot]) for (const name of ["gone", "old", "term", "agent-one"]) {
        mkdirSync(join(r, name), { recursive: true });
        utimesSync(join(r, name), new Date(0), new Date(0));
      }
      const now = Date.now();
      expect((await rust("quota", args("gc", "", { now }))).removed).toBe(quota.gcJobQuotaChannels(db, now));
      expect(existsSync(join(rustRoot, "term"))).toBe(true);
      for (const name of ["gone", "old", "term", "agent-one", "agent-two-b"]) expect(existsSync(join(rustRoot, name))).toBe(existsSync(join(bunRoot, name)));

      quota._resetJobQuotaState();
      const written = quota.refreshLiveJobQuotas(db);
      expect((await rust("quota", args("refresh", "", { path: tool }))).written).toBe(written);
      db.run("DROP TABLE tasks");
      expect((await rust("quota", args("read", "agent:one"))).count).toBe(quota.countLiveDispatchedAgents(db));
    } finally {
      spy.mockRestore();
      if (previousRoot === undefined) delete process.env.TOPICS_JOB_QUOTA_DIR;
      else process.env.TOPICS_JOB_QUOTA_DIR = previousRoot;
      db.close();
    }
  });
});

describe("budget governor", () => {
  const scenario = async (runs: any[], steps: any[], failSignal: number[] = [], failRecord: string[] = []) => {
    let events: unknown[] = [];
    let step: any = {};
    governor._resetFreezableRuns();
    const offs = runs.map((r) => governor.registerFreezableRun({ ...r }));
    const clock = spyOn(Date, "now").mockImplementation(() => step.now);
    const bun = governor.createBudgetGovernor({
      read: () => step.reading ?? null,
      signalTree: async (pid, sig) => {
        if (failSignal.includes(pid)) throw new Error("no");
        events.push(["signal", pid, sig]);
      },
      log: (m) => events.push(["log", m]),
      note: (id, text) => events.push(["note", id, text]),
      table: () => {
        const busy = (r: { pid: number }) => ({ pid: r.pid, ppid: 1, command: "busy", cpuPct: 100 });
        return { rows: step.rows ?? [...runs, ...(step.commands ?? [])].map(busy), launcher: "" };
      },
      agentCommands: async () => (step.commands ?? []).map((c: object) => ({ ...c })),
      record: async (id, pid) => {
        if (failRecord.includes(id)) throw new Error("disk full");
        events.push(["record", id, pid]);
      },
      release: (id) => events.push(["release", id]),
    });
    const out: unknown[] = [];
    try {
      for (step of steps) {
        if (step.thawAll) await bun.thawAll();
        else await bun.sampleOnce();
        out.push({ events, frozen: bun.frozenIds() });
        events = [];
      }
    } finally {
      clock.mockRestore();
      offs.forEach((off) => off());
    }
    expect(await rust("governor", { runs, steps: steps.map((s) => ({ ...s, commands: s.commands ?? [] })), failSignal, failRecord })).toEqual(wire(out));
    return out as { events: unknown[] }[];
  };

  const run = (id: string, pid: number, startedAt: number, more: object = {}) => ({ id, pid, name: id.toUpperCase(), startedAt, ...more });
  const over = (now: number) => ({ now, reading: { used: 10, budget: 5, at: now } });
  const under = (now: number) => ({ now, reading: { used: 1, budget: 5, at: now } });

  test("a light check is not stopped, and one that ends while stopped is released", async () => {
    const rows = [{ pid: 11, ppid: 1, command: "swift build", cpuPct: 400 }, { pid: 12, ppid: 1, command: "sleep 600", cpuPct: 0 }];
    const steps = [0, 20_000, 40_000, 60_000, 80_000].map((now) => ({ ...over(now), rows }));
    const out = await scenario([run("build", 11, 1), run("idle", 12, 2)], steps);
    expect(out.flatMap((s) => s.events).filter((e: any) => e[0] === "signal")).toEqual([["signal", 11, "SIGSTOP"]]);
  });

  test("freeze, thaw, expiry, immunity, thaw all", async () => {
    const steps = [over(0), over(20_000), over(40_000), over(60_000), under(80_000), under(100_000), over(120_000), over(140_000), over(400_000), over(420_000), { now: 500_000, thawAll: true }, { now: 510_000 }];
    const out = await scenario([run("a", 11, 1, { taskId: "card-1" }), run("b", 12, 2), run("q", 13, 3, { queued: true })], steps);
    expect(out.flatMap((s) => s.events).length).toBeGreaterThan(8);
  });

  test("agent commands, failing signal and failing record", async () => {
    const commands = [run("cmd", 21, 5)];
    const steps = [over(0), over(20_000), over(40_000), over(60_000), under(80_000), under(100_000), under(120_000), under(140_000)].map((s) => ({ ...s, commands }));
    await scenario([run("a", 11, 1)], steps);
    await scenario([run("a", 11, 1), run("b", 12, 2)], steps, [21], ["b"]);
    await scenario([], steps, [], []);
  });
});

describe("card prices", () => {
  const ci = { cmd: "github-ci:" + " unit" };
  const local = { cmd: "tsc --noEmit" };
  const flagged = (c: { cmd: string }) => ({ ...c, local: !boardHasNoLocalChecks([c as never], ""), elsewhere: isCiEvidenceCheck(c) });
  const boards = {
    ci: { dispatchUseWorktree: true, reviewChecks: [ci] },
    none: { dispatchUseWorktree: false, reviewChecks: [] },
    wt: { dispatchUseWorktree: true, reviewChecks: [] },
    local: { dispatchUseWorktree: false, reviewChecks: [local, ci] },
  };
  const tasks: Record<string, { projectId?: string; dispatchWeight?: string }> = {
    a: { projectId: "local" }, b: { projectId: "ci" }, c: { projectId: "local", dispatchWeight: "heavy" }, d: {}, e: { projectId: "meas" },
  };

  test("weight, price and reservation on several measurement sets", async () => {
    const launches = ["a", "b", "c", "d", "e", "unknown"].map((t, i) => [t, i * 30_000]);
    const sets = [
      { peaks: [], cli: false },
      { peaks: [3, 0, 7, 5.5], cli: true, measured: { meas: 2.5, local: -1 }, machine: 0.25, measuredPeaks: [1, 9, 4, 2] },
      { peaks: [8], cli: false, machine: 3, measuredPeaks: [2, 2], observed: { a: 1, d: 99 }, own: { b: 3.5 } },
      { peaks: [4.5], cli: true, measuredPeaks: [6, 7, 8, 9, 10], burst: { a: 2 }, own: { c: 1 }, live: { a: { nowGB: 1, peakGB: 2, samples: 5 }, b: { nowGB: 3, peakGB: 3, samples: 3 }, c: { nowGB: 0.5, peakGB: 9, samples: 4 }, d: { nowGB: 1, peakGB: 2, samples: 2 }, e: { nowGB: 1, peakGB: 1.5, samples: 9 } } },
    ];
    for (const set of sets as any[]) {
      const bun = createCardPrices({
        peaks: () => set.peaks, isCliRuntime: () => set.cli, board: (id) => (boards as any)[id], taskOf: (id) => tasks[id],
        measured: (id) => set.measured?.[id] ?? null, machineMeasured: () => set.machine ?? null,
        observedGB: (id) => set.observed?.[id] ?? null, liveGB: (id) => set.live?.[id] ?? null, burstGB: (id) => set.burst?.[id] ?? null,
        ownPeakGB: (id) => set.own?.[id] ?? null, measuredPeaks: () => set.measuredPeaks ?? [],
      });
      const calls: any[] = [];
      const expected: unknown[] = [];
      for (const projectId of [undefined, "ci", "none", "wt", "local", "meas", "nope"]) for (const dispatchWeight of [undefined, "heavy", "light"]) {
        calls.push({ fn: "weightFor", projectId, dispatchWeight }, { fn: "priceFor", projectId, dispatchWeight });
        expected.push(cardWeightOf((boards as any)[projectId ?? ""], dispatchWeight), bun.priceFor(projectId, dispatchWeight));
      }
      for (const now of [0, 100_000, 1_000_000]) {
        calls.push({ fn: "reservedMemGB", launches, now }, { fn: "reservationPerCard", launches, now });
        expected.push(bun.reservedMemGB(launches as never, now), bun.reservationPerCard(launches as never, now));
      }
      const reservation = { cli: reservationForRuntime(true), native: reservationForRuntime(false) };
      const fixture = { ...set, reservation, tasks, boards: Object.fromEntries(Object.entries(boards).map(([id, b]) => [id, { ...b, reviewChecks: b.reviewChecks.map(flagged) }])) };
      expect(await rust<any[]>("cards", { fixture, calls })).toEqual(wire(expected));
    }
  });
});

describe("dispatcher usage ledger", () => {
  test("anchor, floor, live frames, retry wait and machine block", async () => {
    let world: any = {};
    let events: unknown[] = [];
    const spies = [
      spyOn(spendCap, "bookSessionCost").mockImplementation(((s: any, r: any) => {
        s.costCents = Math.max(s.costCents, (r.costCents ?? 0) - (s.offset.costCents ?? 0));
      }) as never),
      spyOn(blockSignal, "daySpendSentence").mockImplementation(((d: string) => `day ${d}`) as never),
      spyOn(stopReason, "describeTurnEnd").mockImplementation(((e: any) => `ended ${e.kind}`) as never),
      spyOn(dispatchSupport, "summarizeToolInput").mockImplementation(((name: string, input: unknown) => (typeof input === "string" ? `${name}:${input}` : null)) as never),
      spyOn(Date, "now").mockImplementation(() => world.now),
    ];
    const core = {
      deps: {
        getSessionUsage: (k: string) => world.usage?.[k],
        sessionActivity: (k: string) => world.activity?.[k],
        broadcast: (f: unknown) => events.push(["broadcast", wire(f)]),
        usageTickMs: 1e9,
        svc: {
          get: (id: string) => (world.tasks?.[id] ? { task: world.tasks[id] } : null),
          raiseAgentUsage: (u: any) => events.push(["raise", u.taskId, u.tokens, u.cacheReadTokens, u.costCents, u.unpricedCostTokens]),
          recordAgentUsage: (u: any) => events.push(["ms", u.taskId, u.addMs]),
          framingMark: (id: string) => world.marks?.[id] ?? null,
          addComment: (c: any) => events.push(["comment", c.taskId, c.content]),
        },
      },
      floorHeldNoted: new Map(), liveTurns: new Map(), usageLedgers: new Map(), shared: { usageTicker: null as any },
    };
    const bun = createUsageLedger({
      core, queue: { emit: () => {} }, hold: { queueChip: (t: any) => events.push(["chip", t.id]) },
      admission: {
        admissionVerdictNow: () => world.admission ?? {}, spendBrake: { dayBlock: () => world.day ?? null }, pressureBlock: () => world.pressure ?? null,
      },
    } as never) as any;

    const tasks = { k: { id: "k", projectId: "p", agentTokens: 100, agentCacheReadTokens: 10, agentCostCents: 5, agentMs: 0, model: "m1" }, j: { id: "j", projectId: "p", agentMs: 7 } };
    const u = (billableTokens: number, cacheReadTokens: number, costCents = 0) => ({ billableTokens, cacheReadTokens, costCents });
    const mark = { text: "t", priorityAuto: true, marks: 2 };
    const w = (more: object = {}) => ({ now: 1000, tasks, usage: { s1: u(50, 5, 2), s2: u(10, 1) }, ...more });
    const steps: any[] = [
      { fn: "anchor", taskId: "k", sessionKey: "" }, { fn: "anchor", taskId: "nope", sessionKey: "s1" }, { fn: "anchor", taskId: "k", sessionKey: "s1" },
      { fn: "book", taskId: "k", sessionKey: "s1", world: w({ usage: { s1: u(80, 9, 11) } }) },
      { fn: "book", taskId: "k", sessionKey: "s1", world: w({ usage: { s1: u(70, 6, 3) } }) },
      { fn: "book", taskId: "k", sessionKey: "s2", model: "m2" }, { fn: "book", taskId: "k", sessionKey: "gone" },
      { fn: "start", taskId: "k", sessionKey: "s1", t0: 500, model: "m1", world: w({ marks: { k: mark }, activity: { s1: { name: "Bash", input: "ls", since: 4 } } }) },
      { fn: "start", taskId: "j", sessionKey: "s2", t0: 600 },
      { fn: "tick", world: w({ marks: { k: mark }, usage: { s1: u(90, 5), s2: u(4, 1) } }) },
      { fn: "tick", world: w({ marks: { k: { ...mark, marks: 3 } }, activity: { s1: { name: "", input: "x", since: 1 } } }) },
      { fn: "retry", taskId: "k", wait: { at: 9, attempt: 2, cap: 3, free: false, end: { kind: "crash", detail: "boom" } } },
      { fn: "ms", taskId: "k", t0: 100 }, { fn: "end", taskId: "k" }, { fn: "end", taskId: "k" }, { fn: "end", taskId: "j" },
      { fn: "forget", taskId: "k" }, { fn: "book", taskId: "k", sessionKey: "s1" },
      { fn: "block", taskId: "k" }, { fn: "block", taskId: "k", world: w({ admission: { kind: "cpu", reason: "busy" } }) },
      { fn: "block", taskId: "k", world: w({ admission: { kind: "cpu", reason: "still busy" } }) },
      { fn: "block", taskId: "k", world: w({ day: "over" }) }, { fn: "block", taskId: "k", world: w({ pressure: "swap" }) },
    ].map((s: any) => ({ ...s, world: s.world ?? w() }));
    const expected: unknown[] = [];
    try {
      for (const s of steps) {
        world = s.world;
        let answer: unknown = null;
        const task = tasks[s.taskId as "k"];
        if (s.fn === "anchor") answer = bun.anchorUsage(s.taskId, s.sessionKey, s.model)?.billableTokens ?? null;
        if (s.fn === "book") bun.bookUsageFloor(s.taskId, s.sessionKey, s.model);
        if (s.fn === "ms") bun.recordTurnMs(s.taskId, s.t0);
        if (s.fn === "start") bun.startLiveTurn(task, s.sessionKey, s.t0, world.usage[s.sessionKey] ?? null, s.model ?? null);
        if (s.fn === "tick") {
          // The ticker is private: starting and ending a turn with no task broadcasts the same round.
          bun.startLiveTurn({ id: "tmp", agentMs: 1 }, "none", 0, null, null);
          events = events.filter((e: any) => e[1]?.taskId !== "tmp");
          core.liveTurns.delete("tmp");
        }
        if (s.fn === "end") bun.endLiveTurn(s.taskId);
        if (s.fn === "retry") bun.broadcastRetryWait(task, s.wait);
        if (s.fn === "forget") bun.forgetUsage(s.taskId);
        if (s.fn === "block") {
          const block = bun.currentMachineBlock();
          if (block) bun.noteCurrentMachineBlock(task, block);
          answer = block;
        }
        expected.push({ events, answer });
        events = [];
      }
    } finally {
      spies.forEach((s) => s.mockRestore());
      if (core.shared.usageTicker) clearInterval(core.shared.usageTicker);
    }
    expect(await rust("ledger", { steps })).toEqual(wire(expected));
  });
});

describe("sessions stopped by a plan limit", () => {
  test("found, resumed once, also across a restart", async () => {
    const dir = fresh("claude-projects");
    const now = Date.now();
    const resets: Record<string, number> = {};
    const stop = (text: string, ageMin: number, over: object = {}) => {
      const timestamp = new Date(now - ageMin * 60_000).toISOString();
      const parsed = parseClaudeUsageLimit(text, Date.parse(timestamp));
      if (parsed) resets[text] = parsed.untilMs;
      return JSON.stringify({ type: "assistant", isApiErrorMessage: true, entrypoint: "cli", cwd: "/w", timestamp, message: { content: [{ type: "text", text }] }, ...over });
    };
    const msg = (h: number) => `You've hit your limit · resets ${h}am (UTC)`;
    const file = (project: string, name: string, lines: string[], ageMin = 120) => {
      mkdirSync(join(dir, project), { recursive: true });
      const path = join(dir, project, name);
      writeFileSync(path, lines.join("\n") + "\n");
      utimesSync(path, new Date(now - ageMin * 60_000), new Date(now - ageMin * 60_000));
    };
    const old = 30 * 60;
    file("p1", "s1.jsonl", ["not json", stop(msg(1), old)]);
    file("p1", "s2.jsonl", [stop(msg(2), old + 1), JSON.stringify({ type: "system" })]);
    file("p1", "s3.jsonl", [stop(msg(3), old + 2)]);
    file("p2", "s4.jsonl", [stop(msg(4), old + 3)]);
    file("p2", "s5.jsonl", [stop(msg(5), old + 4), JSON.stringify({ type: "user" })]);
    file("p2", "s6.jsonl", [stop("Your spend limit is reached, resets 6am", old)]);
    file("p2", "s7.jsonl", [stop(msg(7), old, { entrypoint: "sdk" })]);
    file("p2", "s8.jsonl", [stop(msg(8), old)], 5);
    file("p2", "s9.jsonl", [stop(msg(9), old)], 50 * 60);
    file("p3", "n.jsonl", [stop(msg(10), old), "null"]);
    file("p3", "big.jsonl", ["x".repeat(70_000), stop(msg(11), old + 9)]);
    file("p3", "note.txt", [stop(msg(12), old)]);
    file("p3", "nocwd.jsonl", [stop(msg(1) + " ", old, { cwd: 3 })]);
    const later = now + 1000;
    expect(await rust("limit", { what: "find", dir, now: later, resets })).toEqual(wire(limit.findStoppedSessions(dir, later)));
    expect(limit.findStoppedSessions(dir, later).length).toBeGreaterThanOrEqual(5);

    const states = { bun: join(root, "resume-bun/state.json"), rust: join(root, "resume-rust/state.json") };
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "");
    const round = async (known: string[], refuse: string[], statePaths = states) => {
      const logs: string[] = [];
      let resumed: string[] | null = null;
      let failed = false;
      try {
        resumed = await limit.runExternalLimitResume({
          projectsDir: dir, statePath: statePaths.bun, now: () => later, knownSessionIds: () => known,
          resume: async (s) => !refuse.includes(s.sessionId), log: (m) => logs.push(m),
        });
      } catch { failed = true; }
      const got = await rust("limit", { what: "run", dir, now: later, resets, known, refuse, state: statePaths.rust });
      expect(got.resumed).toEqual(resumed);
      expect(got.failed).toBe(failed);
      expect(got.state).toBe(existsSync(statePaths.bun) ? readFileSync(statePaths.bun, "utf8") : null);
      expect(got.logs.map((l: string) => l.replace(/: .*/, ""))).toEqual(logs.map((l) => l.replace(/: .*/, "")));
      return resumed;
    };
    expect((await round(["s4"], ["s2"]))!.length).toBeGreaterThan(0);
    await round(["s4"], []);
    await round([], []);
    expect(await round([], [])).toEqual([]);
    await round([], [], { bun: join(blocked, "a/state.json"), rust: join(blocked, "b/state.json") });
    writeFileSync(states.bun, "null");
    writeFileSync(states.rust, "null");
    await round([], []);
    writeFileSync(states.bun, "{broken");
    writeFileSync(states.rust, "{broken");
    await round([], []);
  });
});

describe("project quota pause sweep", () => {
  test("open, close, burned points, stale pauses and errors", async () => {
    const path = join(root, "sweep.db");
    const db = new Database(path);
    db.run("CREATE TABLE project_quota (project_id TEXT, paused_at INTEGER)");
    db.run("INSERT INTO project_quota VALUES ('stale', 1), ('open', NULL), ('a', 1)");
    db.run("CREATE TABLE projects (id TEXT, name TEXT)");
    const row = (projectId: string | null, measured24h: number | null) => ({ projectId, measured24h, projectPath: projectId && `/p/${projectId}` });
    const rounds: any[] = [
      { rows: [row(null, 4), row("", 1), row("a", 12.125), row("b", null)], changes: { a: "opened" }, paused: ["a", "b"] },
      { rows: [row("a", 13.5)], changes: {}, paused: ["a", "stale"] },
      { rows: [row("a", 14.375), row("c", 1)], changes: { c: "throw", stale: "closed" }, paused: ["a"] },
      { rows: [row("a", 3)], changes: { a: "closed" }, paused: [] },
      { rows: [], changes: { stale: "throw" }, paused: [] },
      { error: "no quota" },
      { rows: null },
    ];
    let round: any;
    let events: unknown[] = [];
    const spies = [
      spyOn(projectLimit, "noteAgentHomeProject").mockImplementation((id, folder) => void events.push(["note", id, folder ?? null])),
      spyOn(pause, "reconcilePause").mockImplementation(((_: unknown, id: string, points: number | null) => {
        events.push(["reconcile", id, points]);
        const change = round.changes[id];
        if (change === "throw") throw new Error("broken");
        return change ?? null;
      }) as never),
      spyOn(pause, "projectIsPaused").mockImplementation(((_: unknown, id: string) => round.paused.includes(id)) as never),
    ];
    const expected: unknown[] = [];
    try {
      for (round of rounds) {
        runProjectQuotaPauseSweep(db, {
          computeQuota: () => {
            if (round.error) throw new Error(round.error);
            return round.rows ? ({ projects: round.rows } as never) : null;
          },
          onPauseOpened: (id, points) => events.push(["broadcast", id], ["opened", id, points]),
          onPauseClosed: (id) => events.push(["broadcast", id], ["closed", id]),
          log: (m) => events.push(["log", m]),
        }, 1000);
        expected.push(events);
        events = [];
      }
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(await rust("sweep", { db: path, rounds })).toEqual(wire(expected));
    db.close();
  });
});

describe("fleet reading", () => {
  test("samples, instant CPU, ended children, machine floor and load", async () => {
    let step: any;
    const sockets = [{ kind: "pty-bridge", path: "/s/pty.sock" }, { kind: "ai-bridge", path: "/s/ai.sock" }];
    const sessions = [{ sessionId: "1", cpuPercent: 25 }, { sessionId: "2", cpuPercent: null }];
    const projects = ["/p/one"];
    const summarize = (rows: any[], roots: unknown, instant: any, n: number, s: unknown[], scripts: unknown[], _r: unknown, extra: any) => ({
      processCount: rows.length, memoryMB: rows.length * 100, cpuPercent: rows.map((r) => instant?.(r) ?? r.cpu).reduce((a, b) => a + b, 0) / n, cpuCores: n, roots,
      sessions: s, scriptsMB: 512, scriptsCpuPercent: scripts.length * 2, otherCpuPercent: 1,
      otherByProject: extra.projectPaths.map((projectPath: string) => ({ projectPath, processCount: 1, memoryMB: 5, cpuPercent: 10 })),
    });
    const spies = [
      spyOn(fleetSummary, "summarizeFleet").mockImplementation(summarize as never),
      spyOn(cores, "machineCores").mockImplementation(() => 8),
      spyOn(Date, "now").mockImplementation(() => step.now),
    ];
    const row = (pid: number, cpuSeconds: number, command: string, cpu = 3) => ({ pid, ppid: 1, rssKB: 1, cpu, cpuSeconds, command });
    const table = (k: number) => [row(process.pid, k, "bun server.ts /s/pty.sock"), row(2, k * 2, "node --socket /s/pty.sock"), row(3, 10 - k, "ai /s/ai.sock")];
    const t = 1_000_000;
    const steps = [
      { now: t, machine: null, children: 1, tables: [] as any[] },
      { now: t, machine: null, children: 1, tables: [[]] },
      { load: true, now: t, machine: 90, children: 2, tables: [table(1), table(2)] },
      { load: true, now: t + 1000, machine: 90, children: 3, tables: [table(9)] },
      { load: true, now: t + 5000, machine: null, children: 7.5, tables: [table(4)] },
      { load: true, now: t + 10_000, machine: 1, children: 7, tables: [[]] },
      { load: true, now: t + 20_000, machine: 50, children: null, tables: [table(6)] },
    ];
    const expected: unknown[] = [];
    try {
      fleet._resetFleetSockets();
      fleet._resetFleetUsageCache();
      for (const s of sockets) fleet.registerFleetSocket(s.kind as never, s.path);
      fleet.registerFleetSessionSource(() => sessions as never);
      fleet.registerFleetProjectSource(() => projects);
      fleet._setMachineCpuSource(() => step.machine);
      fleet._setChildrenCpuSource(() => step.children);
      for (step of steps) {
        const queue = step.tables.slice();
        const usage = await fleet.getFleetUsage(async () => {
          if (!queue.length) throw new Error("no table");
          return queue.shift()!;
        });
        expected.push({ usage, load: step.load ? fleet.fleetLoadSync() : null, units: fleet.fleetSessionCoreUnits() });
      }
    } finally {
      fleet._resetFleetSockets();
      fleet._resetFleetUsageCache();
      fleet._setMachineCpuSource(null);
      fleet._setChildrenCpuSource(null);
      spies.forEach((s) => s.mockRestore());
    }
    expect(await rust("fleet", { sockets, sessions, projects, steps, pid: process.pid })).toEqual(wire(expected));
  });
});
