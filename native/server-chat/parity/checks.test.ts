/**
 * The `checks` modules in Rust against the Bun code, on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 *   bun test ./native/server-chat/parity/checks.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMBEDDED_MIGRATIONS } from "../../../scripts/lib/db/migrations-embedded";
import { parseBrowserWsMessage } from "../../../shared/browser-ws-messages";
import { decodeExitReason, encodeExitReason } from "../../../shared/terminal-messages";
import { resolveSessionDefaults } from "../../../shared/session-defaults";
import { EFFORT_TIERS, CODEX_REASONING_EFFORTS, MUSE_REASONING_EFFORTS } from "../../../shared/effort";
import { SUBAGENT_MODELS } from "../../../shared/subagent-models";
import { BIND_LOOPBACK_NOTE, runScriptBindNote } from "../../../shared/background-work";
import { NODE_UNREACHABLE_ERROR, PARKED_STOPPED, projectIdForPath, statusEventEnters, WAITING_MEMORY_REASON, isAgentWorking } from "../../../shared/board";
import { waitOnPerson } from "../../../shared/waits-on-person";
import { agentAskInThread, asksOnlyApproval } from "../../../shared/workflow";
import { delegationPolicy } from "../../../server/lib/delegation-policy";
import { isTopicsSecretPath } from "../../../server/lib/topics-secret-path";
import * as hooks from "../../../scripts/lib/topics-hooks";
import * as hookScript from "../../../server/lib/topics-hook-script";
import * as prompt from "../../../server/lib/topics-agent-prompt";
import { sessionIsFree, switchSessionToFree } from "../../../server/lib/session-free-mode";
import { configureSessionParkingForTracker, parkTopicSession } from "../../../server/lib/session-parking";
import { createRateTracker } from "../../../server/lib/session-rate";
import { attachRemoteJobs, attributeProcesses, jobOwners, programOf } from "../../../server/lib/session-attribution";
import { createSessionConsumption } from "../../../server/services/session-consumption";
import { resolveSessionProjects } from "../../../server/lib/session-project-map";
import * as defaults from "../../../server/lib/session-defaults";
import { createDetachedTopic, createTopicCore, switchTopicCore } from "../../../server/lib/session-control-core";
import * as orchestrator from "../../../server/services/global-orchestrator-session";
import * as check from "../../../server/services/topics-check";
import { createCures, memorySilenceReason, resourceFloorActiveNow } from "../../../server/services/topics-check-cures";
import { reservationForRuntime } from "../../../server/services/dispatch-no-check-exemption";
import * as daily from "../../../server/services/topics-check-daily";
import * as perf from "../../../server/services/topics-check-perf";
import { createTasksShared } from "../../../server/services/tasks/shared";
import { DISPATCH_MEM_FLOOR_GB, DISPATCH_MEM_FLOOR_NATIVE_GB } from "../../../server/services/dispatch-capacity";
import { PLAN_SPENT_NOTE } from "../../../server/services/task-dispatcher-support";
import { EMPTY_RUN_PIN_MS } from "../../../server/services/task-dispatcher-remote-node-empty";
import { WAKE_FAIL_THRESHOLD } from "../../../server/services/wake-breaker";
import { startDriver } from "./driver";

const root = mkdtempSync(join(tmpdir(), "parity-checks-"));
let driver: ReturnType<typeof startDriver>;
beforeAll(() => { driver = startDriver({ PATH: process.env.PATH, HOME: root, TZ: "UTC" }); });
afterAll(() => { driver?.stop(); rmSync(root, { recursive: true, force: true }); });

const plain = <T>(v: T): T => (v === undefined ? null : JSON.parse(JSON.stringify(v))) as T;
const rust = <T = any>(op: string, args: unknown) => driver.call<T>(op, args);
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const SCHEMA = (() => {
  const d = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) d.run(m.sql);
  return d.serialize();
})();
let files = 0;
/** A database with the shipped schema, on disk so both sides open it. */
function database(fill?: (d: Database) => void): { db: Database; path: string } {
  const path = join(root, `db-${files++}.sqlite`);
  writeFileSync(path, SCHEMA);
  const db = new Database(path);
  db.run("PRAGMA foreign_keys = OFF");
  fill?.(db);
  return { db, path };
}
/** Inserts a row, filling the NOT NULL columns it does not name. */
function insert(db: Database, table: string, row: Record<string, string | number | null>) {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[];
  const full = { ...row };
  for (const c of columns) {
    if (c.name in full || c.dflt_value !== null || (!c.notnull && !c.pk)) continue;
    if (c.pk && /INT/i.test(c.type)) continue;
    full[c.name] = /INT|REAL/i.test(c.type) ? 0 : "x";
  }
  const names = Object.keys(full);
  db.query(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(full));
}

describe("wire types and small rules", () => {
  test("browser socket messages, errors included", async () => {
    const values: unknown[] = [
      null, 1, "x", [], {}, { type: "x" }, { type: 3 }, { type: "frame" },
      { type: "frame", data: "d", metadata: { timestamp: 1, deviceWidth: 2, extra: 3 } },
      { type: "resize", width: -1.5, height: 0, deviceScaleFactor: 4 }, { type: "resize", width: 1e300, height: 2, layout: "z" },
      { type: "resize", width: 10, height: 20, deviceScaleFactor: 3, driving: true, layout: "own" },
      { type: "input", action: "a", payload: { x: "1", scrollFrom: "x".repeat(65), anchor: {}, extra: 1 } },
      { type: "input", action: "click", payload: { x: 1, button: "left", anchor: { lx: 1, ly: 2, rx: 3, ry: 4, main: true }, zz: 1 } },
      { type: "input", action: "click" }, { type: "input", action: "type", payload: null },
      { type: "nav", url: "u", phase: "loading", canGoBack: 1 }, { type: "console", level: "info", text: "t" },
      { type: "take_control", extra: 1 }, { type: "download", filename: "f", href: "h", state: "started" },
      { type: "engine", engine: "native", extensions: 0 }, { type: "set_engine", engine: "x" },
      { type: "viewers", count: -1 }, { type: "viewers", count: 1.5 }, { type: "viewers", count: 2 },
      { type: "native_host_status", sharing: true, devices: 1, kbps: -1, delayMs: 0 },
      { type: "webrtc_ice", candidate: "c", sdpMid: null, sdpMLineIndex: "1" }, { type: "webrtc_ice", candidate: "c", sdpMid: null },
      { type: "webrtc_offer", sdp: "s", stream: null }, { type: "render_mode", mode: "dom", host: "native" },
      { type: "dom_event" }, { type: "dom_event", event: { a: [1] } }, { type: "dom_event_chunk", id: "i", index: 0, total: 1, data: "d" },
      { type: "focus_field", field: {} }, { type: "focus_field" }, { type: "focus_field", field: { tag: "input", type: "email", more: 1 } },
      { zz: 1, type: "host_ping" }, { type: "host_share_state", sharing: "yes" },
    ];
    for (const value of values) expect(await rust("browser_ws", { value })).toEqual(plain(parseBrowserWsMessage(value)));
  });

  test("terminal exit reasons", async () => {
    for (const [word, code, reason] of [["ended", 0, "ended:0"], ["dormant", -9, "dormant:-9"], ["ended", null, "ended"], ["ended", 1.5, "ended:x"], ["ended", 3, "other:3"], ["ended", 4, ""], ["ended", 5, "ended:-"]] as const) {
      expect(await rust("exit_reason", { word, code, reason })).toEqual({ encoded: encodeExitReason(word, code), decoded: decodeExitReason(reason) });
    }
  });

  test("session defaults resolve per field", async () => {
    const layers = [null, { model: "m", fast: false }, { provider: "p", model: "other", fast: true, effort: "low" }];
    expect(await rust("resolve_defaults", { layers })).toEqual(plain(resolveSessionDefaults(...layers)));
  });

  test("secret paths", async () => {
    for (const path of ["a/.topics-secrets/k", "a\\.TOPICS-Secrets", ".topics-secretsx/a", "", "x/y"]) {
      expect(await rust("secret_path", { path })).toBe(isTopicsSecretPath(path));
    }
  });
});

describe("hooks", () => {
  test("settings, worktree settings and merge", async () => {
    const script = "/h o/post-hook.sh";
    const a = { PreToolUse: [{ matcher: "Bash", hooks: [] }] };
    const b = { PreToolUse: [{ hooks: [] }], Stop: [{ matcher: "x" }] };
    for (const [left, right] of [[a, b], [a, null], [null, null]] as const) {
      expect(await rust("hooks", { script, a: left, b: right })).toEqual(plain({
        settings: hooks.topicsHooksSettings(script),
        worktree: hooks.topicsWorktreeHooksSettings(script),
        merged: hooks.mergeHooks(left ?? undefined, right ?? undefined),
      }));
    }
  });

  test("the script is written once, with mode 755, and rewritten when its mode drifts", async () => {
    const home = join(root, "hooks-home");
    const off = hookScript.sessionWorktreeHookPath(home) === null;
    const args = { home, worktreeHooks: off ? "off" : "on" };
    const first = await rust("hook_script", args);
    expect(first.written).toBe(true);
    const path = hookScript.hookScriptPath(home);
    expect(hookScript.writeHookScript(path)).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o755);
    expect(first.paths).toEqual([path, hookScript.worktreeHookPath(home), hookScript.delegationHookPath(home)]);
    expect(first.session).toEqual(hookScript.sessionWorktreeHookPath(home));
    expect(first.settings).toEqual(plain(hookScript.claudePaneSettings(home)));
    expect(first.worktreeScript).toBe(hookScript.WORKTREE_HOOK_SCRIPT);
    expect((await rust("hook_script", args)).written).toBe(false);
    Bun.spawnSync(["chmod", "644", path]);
    expect((await rust("hook_script", args)).written).toBe(true);
  });
});

describe("agent prompt and efforts", () => {
  const shared = {
    bindNote: BIND_LOOPBACK_NOTE,
    scriptNotes: Object.fromEntries(["with `mcp__topics__run_command`", "as a shell command"].map((how) => [how, runScriptBindNote(how)])),
    delegationPolicy: delegationPolicy(),
    effortTiers: EFFORT_TIERS, codexEfforts: CODEX_REASONING_EFFORTS, museEfforts: MUSE_REASONING_EFFORTS,
  };

  test("every variant of the system prompt, and the language lines", async () => {
    for (const lang of ["it", "en", "auto"] as const) {
      expect(await rust("language", { lang })).toEqual([prompt.languageDirective(lang), prompt.languageReminder(lang)]);
      for (const platform of ["linux", "win32"] as const) for (const boardAgent of [false, true]) for (const headless of [false, true]) for (const delegate of [false, true]) {
        expect(await rust("system_prompt", { ...shared, lang, platform, boardAgent, headless, delegate }))
          .toBe(prompt.topicsAgentSystemPrompt(lang, platform, boardAgent, headless, delegate));
      }
    }
  });

  test("effort tiers: override, environment and the Codex config", async () => {
    const names = ["TOPICS_CLAUDE_EFFORT", "CLAUDE_EFFORT", "TOPICS_CODEX_REASONING_EFFORT", "CODEX_REASONING_EFFORT", "TOPICS_MUSE_REASONING_EFFORT", "TOPICS_MCP_OUTPUT_TOKENS"];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    const config = join(root, "codex.toml");
    writeFileSync(config, '# c\nmodel = "x"\nmodel_reasoning_effort = "ULTRA"\n[profile]\nmodel_reasoning_effort = "low"\n');
    const table = join(root, "codex-table.toml");
    writeFileSync(table, '[profile]\nmodel_reasoning_effort = "low"\n');
    const envs: Record<string, string>[] = [
      {}, { TOPICS_CLAUDE_EFFORT: " High ", TOPICS_CODEX_REASONING_EFFORT: "none", TOPICS_MUSE_REASONING_EFFORT: "none" },
      { TOPICS_CLAUDE_EFFORT: "off", TOPICS_CODEX_REASONING_EFFORT: "default", TOPICS_MUSE_REASONING_EFFORT: "off", TOPICS_MCP_OUTPUT_TOKENS: "none" },
      { CLAUDE_EFFORT: "low", CODEX_REASONING_EFFORT: "medium", TOPICS_MCP_OUTPUT_TOKENS: "12abc" },
      { TOPICS_CLAUDE_EFFORT: "bogus", TOPICS_CODEX_REASONING_EFFORT: "bogus", TOPICS_MUSE_REASONING_EFFORT: "bogus", TOPICS_MCP_OUTPUT_TOKENS: "many" },
      { TOPICS_MCP_OUTPUT_TOKENS: "-3" }, { TOPICS_MCP_OUTPUT_TOKENS: "+7" },
    ];
    try {
      for (const env of envs) for (const override of [null, "", "MAX", "nope", "ultra", "minimal"]) for (const configPath of [config, table, join(root, "missing.toml")]) {
        for (const n of names) { if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n]; }
        expect(await rust("efforts", { ...shared, env, override, configPath })).toEqual({
          claude: prompt.resolveClaudeEffort(override),
          codex: prompt.resolveCodexReasoningEffort({ configPath, topicOverride: override }),
          muse: prompt.resolveMuseReasoningEffort({ topicOverride: override }),
          mcp: prompt.resolveMcpOutputTokens(),
        });
      }
    } finally {
      for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
    }
  });

  test("the effort of a topic is best effort", async () => {
    const { db, path } = database((d) => insert(d, "topics", { id: "t1", effort: "high" }));
    for (const id of ["t1", "nope", null]) expect(await rust("topic_effort", { db: path, id })).toEqual(prompt.topicEffortFor(db, id));
  });
});

describe("free mode, parking, rate", () => {
  test("only known levels that never ask are free", async () => {
    for (const level of ["ask", "auto-apply", "yolo", "typo", "", null]) {
      for (const topic of [{ id: "t", autonomyLevel: level ?? undefined, updatedAt: "old" }, null]) {
        const calls: unknown[] = [];
        const nowIso = iso(NOW);
        const change = switchSessionToFree({
          getTopicBySessionKey: () => (topic ? { ...topic } as never : null),
          saveSingleTopic: (t) => calls.push(["save", { ...t, updatedAt: nowIso }]),
          broadcastToAll: (m) => calls.push(["broadcast", { ...m, topic: { ...m.topic, updatedAt: nowIso } }]),
        }, "k");
        if (change?.changed) change.topic.updatedAt = nowIso;
        const got = await rust("free_mode", { level, topic: plain(topic), nowIso, asks: { ask: true, "auto-apply": !sessionIsFree("auto-apply") } });
        expect(got).toEqual(plain({ free: sessionIsFree(level), change, calls }));
      }
    }
  });

  test("parking reaches the tracker only when there is a session", async () => {
    const sessions = { "topic:a": "s1" };
    for (const [key, fail] of [["topic:a", false], ["topic:b", false], ["", false], [null, false], ["topic:a", true]] as const) {
      const calls: string[] = [];
      configureSessionParkingForTracker({
        getSessionByKey: (k) => { if (fail) throw new Error("broken"); const id = (sessions as Record<string, string>)[k]; return id ? { claudeSessionId: id } : null; },
        noteDormant: (id) => { calls.push(id); return true; },
      });
      parkTopicSession(key);
      expect(await rust("park", { key, sessions, fail })).toEqual(calls);
    }
  });

  test("the output rate over its window", async () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    const events: (string | number)[][] = [];
    let now = 0; let out = 0;
    for (let i = 0; i < 600; i++) {
      now += random(9000);
      const roll = random(20);
      out = roll === 0 ? 0 : out + (roll < 8 ? 0 : random(500));
      events.push(["observe", `k${random(2)}`, out, now]);
      events.push(["rate", `k${random(3)}`, now + random(45_000), random(20_000)]);
      if (random(30) === 0) events.push(["prune", "", now - random(60_000)]);
    }
    const tracker = createRateTracker();
    const seen: unknown[] = [];
    for (const [kind, key, a, b] of events as [string, string, number, number][]) {
      if (kind === "observe") tracker.observe(key, a, b);
      else if (kind === "rate") seen.push([tracker.rate(key, a), tracker.firstSeen(key), tracker.grewWithin(key, a, b)]);
      else tracker.prune(a);
    }
    expect(await rust("rate", { events })).toEqual(plain(seen));
  });
});

const COMMANDS = ["/usr/bin/node x.js", "/Applications/A App.app/Contents/MacOS/A App Helper --type=x", "/x.app/Contents/MacOS/Bare Name", "/x.app/Contents/MacOS/a/b -c", "  bun run  ", "", "/", "claude --flag"];
const procRows = [
  { pid: 10, ppid: 1, memKB: 1000, cpu: 2, command: COMMANDS[0] }, { pid: 11, ppid: 10, memKB: 500, cpu: null, command: COMMANDS[1] },
  { pid: 12, ppid: 11, memKB: 700, cpu: 4.5, command: COMMANDS[0] }, { pid: 20, ppid: 1, memKB: 9000, cpu: 1, command: COMMANDS[2] },
  { pid: 21, ppid: 20, memKB: 300, cpu: 3, command: COMMANDS[3] }, { pid: 30, ppid: 20, memKB: 4000, cpu: null, command: COMMANDS[4] },
  { pid: 31, ppid: 1, memKB: 100, cpu: 1, command: COMMANDS[5] }, { pid: 40, ppid: 1, memKB: 222, cpu: 1, command: COMMANDS[6] },
  { pid: 41, ppid: 40, memKB: 333, cpu: 1, command: COMMANDS[7] }, { pid: 50, ppid: 51, memKB: 5, cpu: 1, command: "loop" }, { pid: 51, ppid: 50, memKB: 5, cpu: 1, command: "loop" },
];

describe("attribution and consumption", () => {
  test("processes, roots, shared slices and responsible parents", async () => {
    const input = {
      rows: procRows, roots: [{ id: "server", pid: 20 }, { id: "bridge", pid: 40 }, { id: "idle", pid: 51 }],
      heads: [{ unit: "a", pid: 10 }, { unit: "b", pid: 30 }, { unit: "z", pid: 10 }, { unit: "a", pid: 41 }],
      unowned: [21], units: ["a", "b", "c"], responsible: { "31": 10, "10": 10 },
    };
    const r = attributeProcesses({ ...input, responsibleOf: (pid) => (input.responsible as Record<string, number>)[pid] ?? null });
    expect(await rust("attribution", input)).toEqual(plain({
      units: [...r.units.values()], unattributed: r.unattributed, billedKB: r.billedKB, scannedKB: r.scannedKB, programs: procRows.map((x) => programOf(x.command)),
    }));
  });

  test("work sent elsewhere is placed by repository, else by label", async () => {
    const sessions = [{ key: "a", board: "board:/r/app", name: "My App" }, { key: "b", board: "board:/r/app", name: "my-app" }, { key: "c", board: null, name: "Site" }];
    const job = { what: "test", project: "MY_APP", repo: null, who: null, since: 5 };
    const jobs = [job, { ...job, repo: "/r/app//" }, { ...job, repo: "/other", project: "Site" }, { ...job, project: null }, { ...job, project: "site" }];
    for (const load of [{ memMB: 100, cpuPct: 7 }, { memMB: null, cpuPct: null }]) {
      const r = attachRemoteJobs(jobs, load, jobOwners(sessions, (p) => `board:${p}`));
      expect(await rust("jobs", { sessions, jobs, load })).toEqual(plain({ bySession: [...r.bySession], unmatched: r.unmatched }));
    }
  });

  test("the whole answer, its cache and the card loads", async () => {
    const usage = (n: number, source: string) => ({ inputTokens: n, outputTokens: 100, cacheReadTokens: 1, cacheWriteTokens: 2, billableTokens: n, source });
    const task = (id: string, extra: object) => ({ id, text: `card ${id}`, projectId: "board:app", model: null, machineId: null, assignedTopicId: null, inProgressAt: iso(NOW - H), updatedAt: null, agentTokens: 0, awaitingAnswer: false, from: null, ...extra });
    const fixed = {
      now: NOW, growth: 25,
      table: { rows: procRows, roots: [{ id: "server", pid: 20 }, { id: "bridge", pid: 40 }], cores: 4 },
      tasks: [task("c1", { assignedTopicId: "aaaaaaaa-1", model: "m" }), task("c2", { machineId: "pc", agentTokens: 7, inProgressAt: null, updatedAt: iso(NOW - 2 * H), awaitingAnswer: true, from: "phone", assignedTopicId: "cccccccc-3" }), task("c3", { agentTokens: 9, inProgressAt: null })],
      terminals: [
        { id: "term1", name: "shell", topicId: null, parentSessionKey: null, createdAt: iso(NOW - 3 * H), busy: true, pid: 41 },
        { id: "term2", name: "sub", topicId: null, parentSessionKey: "topic:aaaaaaaa", createdAt: iso(NOW), busy: false, pid: 12 },
        { id: "term3", name: "of topic", topicId: "bbbbbbbb-2", parentSessionKey: null, createdAt: iso(NOW), busy: false, pid: null },
        { id: "term4", name: "quiet", topicId: null, parentSessionKey: null, createdAt: "not a date", busy: false, pid: 31 },
      ],
      cliPids: [{ sessionKey: "topic:aaaaaaaa", pid: 10 }, { sessionKey: "topic:cccccccc", pid: 30 }],
      nativeCommands: [{ sessionKey: "topic:bbbbbbbb", pid: 11 }],
      scriptOwners: [{ sessionKey: "card-gone", pid: 50 }],
      unownedScripts: [21],
      usage: { "topic:aaaaaaaa": usage(50, "transcript"), "topic:bbbbbbbb": usage(0, "native"), "topic:cccccccc": usage(0, "transcript") },
      turnStarted: { "topic:bbbbbbbb": NOW - 5000 },
      topics: { "topic:bbbbbbbb": { id: "bbbbbbbb-2", name: "Chat B", projectPath: "/r/app", model: "mb" } },
      boardNames: { "board:app": "App" },
      responsible: {},
      remote: { machine: "PC", jobs: [{ what: "t", project: "app", repo: null, who: "w", since: 1 }, { what: "u", project: "nobody", repo: null, who: null, since: null }], load: { memMB: 900, cpuPct: 33 } },
      reads: [NOW, NOW + 500, NOW + 10_000, NOW + 20_000, NOW + 200_000],
    };
    for (const variant of [fixed, { ...fixed, table: null, remote: null }]) {
      let now = NOW;
      const service = createSessionConsumption({
        now: () => now,
        table: async () => variant.table && { ...variant.table, responsibleOf: () => null },
        tasks: () => variant.tasks as never, terminals: () => variant.terminals, cliPids: () => variant.cliPids,
        nativeCommands: () => variant.nativeCommands, scriptOwners: () => variant.scriptOwners, unownedScripts: () => variant.unownedScripts,
        usageOf: (k) => {
          const u = (variant.usage as Record<string, ReturnType<typeof usage>>)[k];
          return u ? { ...u, outputTokens: u.outputTokens + (25 * (now - NOW)) / 1000 } as never : null;
        },
        turnStartedAt: (k) => (variant.turnStarted as Record<string, number>)[k] ?? null,
        topicsBySessionKey: (keys) => new Map(keys.flatMap((k) => { const t = (variant.topics as Record<string, never>)[k]; return t ? [[k, t]] : []; })),
        projectName: (src) => (src.boardId ? (variant.boardNames as Record<string, string>)[src.boardId] ?? null : src.path?.split("/").pop() ?? null),
        remoteMachineName: (id) => (id ? `machine ${id}` : null),
      });
      const answers: unknown[] = [];
      for (const at of variant.reads) {
        now = at;
        answers.push(plain([await service.read({ remote: variant.remote }), service.cardLoads()]));
      }
      // Board ids of the Bun side come from the real `projectIdForPath`; the fake of the driver has its own.
      const rustAnswers = await rust("consumption", variant);
      const boardFree = (v: unknown) => JSON.parse(JSON.stringify(v));
      expect(boardFree(rustAnswers)).toEqual(boardFree(answers));
    }
  });

  test("turn start and topic rows read from the database", async () => {
    const { db, path } = database((d) => {
      insert(d, "topics", { id: "t1", name: "One", session_key: "topic:a", project_path: "/p", model: null });
      insert(d, "messages", { id: "m1", session_key: "topic:a", role: "user", sort_order: 1, timestamp: iso(NOW) });
      insert(d, "messages", { id: "m2", session_key: "topic:a", role: "user", sort_order: 2, timestamp: iso(NOW + 1) });
    });
    expect(await rust("wiring", { db: path, keys: ["topic:a", "topic:b"] })).toEqual({
      turns: [NOW + 1, null],
      topics: [["topic:a", { id: "t1", name: "One", projectPath: "/p", model: null }]],
    });
    db.close();
  });
});

describe("project map and session defaults", () => {
  test("one query for both key shapes", async () => {
    const { db, path } = database((d) => {
      insert(d, "topics", { id: "aaaa-1", session_key: "topic:aaaa", project_path: "/p" });
      insert(d, "topics", { id: "bbbb-2", session_key: "topic:bbbb", project_path: null });
    });
    for (const keys of [[], ["topic:aaaa", "bbbb-2", "", "topic:aaaa", "none"]]) {
      expect(await rust("project_map", { db: path, keys })).toEqual(plain([...resolveSessionProjects(db, keys)]));
    }
  });

  test("patch validation, errors included, view, birth and sub-agent model", async () => {
    const model = SUBAGENT_MODELS[0];
    const app = { provider: "claude-code", model: "m", effort: "high", fast: true, subagentModel: null };
    const bodies: unknown[] = [
      null, 3, {}, { provider: " CLAUDE-CODE ", model: ` ${"y".repeat(250)} `, effort: "HIGH", fast: false, subagentModel: model },
      { provider: "nope", model: 4, effort: "zzz", fast: "yes", subagentModel: "other" }, { provider: "", model: "  ", effort: null, fast: null },
    ];
    const choices = [{ provider: null, model: null, effort: null, fast: null }, { provider: "codex", model: null, effort: "low", fast: null }, { provider: "claude-code", model: "n", effort: null, fast: false }];
    for (const body of bodies) for (const [i, choice] of choices.entries()) {
      const make = () => database((d) => {
        d.run("DELETE FROM projects");
        insert(d, "projects", { id: "p1", path: "/p", session_default_model: "pm", session_default_fast: 0, archived: 0 });
      });
      const bun = make(); const other = make();
      const id = i === 1 ? "missing" : "p1";
      const projectDefaults = defaults.projectSessionDefaults(bun.db, id);
      const byPath = defaults.projectSessionDefaultsForPath(bun.db, "/p");
      const patch = defaults.parseSessionDefaultsPatch(body, new Set(["claude-code", "codex"]));
      const got = await rust("defaults", {
        db: other.path, id, path: "/p", app, body, choice, providers: ["claude-code", "codex"],
        effortTiers: EFFORT_TIERS, subagentModels: SUBAGENT_MODELS, taskSubagentModel: null,
      });
      expect(got.project).toEqual(plain(projectDefaults));
      expect(got.byPath).toEqual(plain(byPath));
      expect(got.view).toEqual(plain(defaults.sessionDefaultsView(projectDefaults, app)));
      expect(got.patch).toEqual(plain(patch));
      expect(got.born).toEqual(plain(defaults.applySessionDefaultsToNewTopic(choice, app)));
      expect(got.subagent).toEqual(defaults.resolveSubagentModelFor(bun.db, id));
      if (patch.ok) {
        expect(got.written).toBe(defaults.writeProjectSessionDefaults(bun.db, id, patch.patch));
        const after = defaults.projectSessionDefaults(bun.db, id);
        expect(got.writes).toEqual(after ? [[id, plain(after)]] : []);
      }
    }
  });
});

describe("switch and create a topic", () => {
  const topic = (id: string, name: string, extra: object = {}) => ({ id, name, sessionKey: `topic:${id}`, ...extra });
  const current = topic("cur", "Here", { projectPath: "/a/app" });
  const topics = [current, topic("t1", "Release  Notes", { projectPath: "/a/app" }), topic("t2", "release notes", { projectPath: "/b" }), topic("t3", "Old", { archived: true }),
    ...Array.from({ length: 12 }, (_, i) => topic(`d${i}`, `daily ${i}`))];
  const run = (calls: unknown[]) => ({
    getTopicById: (id: string) => (topics.find((t) => t.id === id) ?? null) as never,
    countTopics: () => topics.length,
    loadTopics: () => ({ topics: Object.fromEntries(topics.filter((t) => !("archived" in t)).map((t) => [t.id, t])) }) as never,
    saveSingleTopic: (t: unknown) => calls.push(["save", t]),
    slugify: (n: string) => n.toLowerCase().replaceAll(" ", "-"),
    broadcastToAll: (m: unknown) => calls.push(["broadcast", m]),
  });

  test("by id, by name, ambiguous, archived and missing", async () => {
    for (const ref of ["t1", "release notes", "RELEASE", "daily", "daily 3", "t3", "Old", "  ", "nothing", "here"]) {
      const calls: unknown[] = [];
      const result = switchTopicCore(current as never, ref, run(calls));
      expect(await rust("switch_topic", { current, ref, topics })).toEqual(plain({ result, calls }));
    }
  });

  test("a created and a detached topic have the same shape", async () => {
    /** The id and the clock are the only things that differ. */
    const fixed = (v: unknown, id: string) => JSON.parse(JSON.stringify(v).replaceAll(id, "ID").replaceAll(id.slice(0, 8), "ID8").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "NOW"));
    const ids = { newId: "12345678-9abc", nowIso: iso(NOW) };
    for (const from of [current, topic("x", "No project")]) {
      const calls: unknown[] = [];
      const made = createTopicCore(from as never, "A New One", run(calls)).topic;
      const got = await rust("create_topic", { current: from, title: "A New One", topics, ...ids });
      expect(fixed(got, ids.newId)).toEqual(fixed({ topic: made, calls }, made.id));
    }
    const all = { name: "Agent", projectPath: "/p", worktreeId: "w", systemPrompt: "s", effort: "low", model: "m", provider: "codex", topicsRouting: false, autonomyLevel: "ask", background: true, standalone: true, mcpPolicy: "bridge-only" };
    for (const opts of [{ name: "Bare" }, all, { name: "e", projectPath: "", provider: null, topicsRouting: null }]) {
      const calls: unknown[] = [];
      const made = createDetachedTopic(opts as never, run(calls)).topic;
      const got = await rust("detached_topic", { opts: JSON.parse(JSON.stringify(opts, (_k, v) => (v === null ? undefined : v))), topics, ...ids });
      expect(fixed(got, ids.newId)).toEqual(fixed({ topic: made, calls }, made.id));
    }
  });
});

describe("global orchestrator registry", () => {
  test("ensure, reuse, repair, integrity and invariant errors, and the fail-closed reads", async () => {
    const factory = { id: "g1", sessionKey: "topic:g1", provider: "codex" };
    const cases: { setup?: (d: Database) => void; factory?: Record<string, string> }[] = [
      {},
      { factory: { id: "g1", sessionKey: "topic:g1", provider: "claude-code" } },
      { factory: { id: "", sessionKey: "k", provider: "codex" } },
      { factory: { ...factory, projectPath: "/p" } },
      { setup: (d) => insert(d, "topics", { id: "g1", session_key: "topic:g1", provider: "codex" }) },
      { setup: (d) => { insert(d, "global_orchestrator_sessions", { scope: "global", topic_id: "gone", created_at: "a", updated_at: "b" }); } },
      { setup: (d) => { insert(d, "topics", { id: "g1", session_key: "topic:g1", provider: "claude-code" }); insert(d, "global_orchestrator_sessions", { scope: "global", topic_id: "g1", created_at: "a", updated_at: "b" }); } },
      { setup: (d) => { insert(d, "topics", { id: "g1", session_key: "topic:g1", provider: "codex", parent_id: "p" }); insert(d, "global_orchestrator_sessions", { scope: "global", topic_id: "g1", created_at: "a", updated_at: "b" }); } },
      { setup: (d) => d.run("DROP TABLE global_orchestrator_sessions") },
    ];
    const read = (d: Database, id: string) => {
      const r = d.query("SELECT id, session_key AS sessionKey, project_path AS projectPath, worktree_id AS worktreeId, parent_id AS parentId, provider FROM topics WHERE id = ?").get(id) as Record<string, unknown> | null;
      return r && (Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) as never);
    };
    for (const c of cases) for (const ensure of [true, false]) for (const present of [{ id: "g1" }, { id: "other", isGlobalOrchestrator: true }, { id: "g1", isGlobalOrchestrator: true }, { id: "other" }]) {
      const bun = database(c.setup); const other = database(c.setup);
      const made = c.factory ?? factory;
      let result: unknown = null;
      if (ensure) {
        try {
          result = orchestrator.ensureGlobalOrchestratorSession({
            db: bun.db, getTopicById: (id) => read(bun.db, id), createTopic: () => ({ ...made }) as never, now: () => iso(NOW),
            saveTopic: (t: any) => { bun.db.query("INSERT OR REPLACE INTO topics (id, session_key, project_path, worktree_id, parent_id, provider, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x', 'x', 'x', 'x')").run(t.id, t.sessionKey, t.projectPath ?? null, t.worktreeId ?? null, t.parentId ?? null, t.provider ?? null); },
          });
        } catch (e) { result = { error: (e as Error).message }; }
      }
      other.db.close();
      const got = await rust("orchestrator", { db: other.path, ensure, factory: made, nowIso: iso(NOW), topicId: "g1", sessionKey: "topic:g1", present });
      expect(got).toEqual(plain({
        ensure: result,
        byId: orchestrator.getGlobalOrchestratorSessionByTopicId(bun.db, "g1"),
        byKey: orchestrator.getGlobalOrchestratorSessionBySessionKey(bun.db, "topic:g1"),
        eligible: orchestrator.getEligibleGlobalOrchestratorSessionBySessionKey(bun.db, "topic:g1"),
        flags: [orchestrator.isGlobalOrchestratorTopic(bun.db, "g1"), orchestrator.isGlobalOrchestratorSession(bun.db, "topic:g1"), orchestrator.isEligibleGlobalOrchestratorSession(bun.db, "topic:g1")],
        ids: [...orchestrator.listGlobalOrchestratorTopicIds(bun.db)],
        presented: orchestrator.presentGlobalOrchestratorTopic(bun.db, { ...present } as never),
      }));
    }
  });
});

const BOARD = { nodeUnreachableError: NODE_UNREACHABLE_ERROR, waitingMemoryReason: WAITING_MEMORY_REASON, planSpentNote: PLAN_SPENT_NOTE, emptyRunPinMs: EMPTY_RUN_PIN_MS };

/** A seeded board: cards of every shape, machines, threads and moves. */
function board(seed: number) {
  let s = seed;
  const random = (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor(s / 65536) % n; };
  const pick = <T>(xs: T[]): T => xs[random(xs.length)]!;
  const at = () => iso(NOW - random(60) * H / 4 + (random(8) === 0 ? 3 * H : 0));
  return database((d) => {
    d.run("UPDATE app_settings SET auto_dispatch = 1");
    insert(d, "board_settings", { project_id: "p1", dispatch_paused: 0 });
    insert(d, "board_settings", { project_id: "p2", dispatch_paused: seed % 2 });
    for (const [id, status, slots, host] of [["local", "online", null, "here"], ["mac2", pick(["online", "offline"]), pick([0, 4]), "mac2"], ["pc", pick(["offline", "online"]), 0, "pc"]] as const) {
      insert(d, "machines", { id, name: id, hostname: host, status, slots, last_heartbeat_at: at() });
    }
    const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
    for (const [i, id] of ids.entries()) {
      const status = pick(["todo", "todo", "in_progress", "in_progress", "backlog", "done", "review"]);
      insert(d, "tasks", {
        id, project_id: pick(["p1", "p1", "p2"]), text: pick(["c", "for Ada"]), status, archived: 0, description: "d",
        created_at: iso(NOW - (2 + random(80)) * H / 2), updated_at: iso(NOW), reopened_at: random(4) === 0 ? at() : null,
        in_progress_at: status === "in_progress" && random(4) ? at() : null,
        scheduled_at: random(5) === 0 ? at() : null, scheduled_by: random(2) === 0 ? "me" : null,
        dispatch_state: pick([null, null, "queued", "working", "waiting", "needs_input", "failed"]),
        dispatch_error: pick([null, null, null, NODE_UNREACHABLE_ERROR, WAITING_MEMORY_REASON, `x ${PLAN_SPENT_NOTE}`, "why"]),
        dispatch_deferred_until: random(4) === 0 ? at() : null, wait_source: pick([null, "machine"]), wait_since: random(3) === 0 ? at() : null,
        wait_reason: pick([null, "r"]), node_run_open: random(5) === 0 ? 1 : 0, machine_id: pick([null, null, "local", "mac2", "pc"]),
        stay_local: random(5) === 0 ? 1 : 0, stay_local_until: random(8) === 0 ? at() : null,
        parent_task_id: i > 5 && random(5) === 0 ? pick(ids.slice(0, i)) : null,
        blocked_by_task_id: i > 5 && random(5) === 0 ? pick(ids.slice(0, i)) : null,
        human_ask: random(8) === 0 ? "which?" : null, stage: random(10) === 0 ? "human_review" : null,
        assigned_to: random(8) === 0 ? pick(["agent", "Ada", "Bot"]) : null, dispatch_attempts: pick([0, 0, 2]),
      });
    }
    // Green in review with no land order (CHECK-05): one that counts, one asking only for the approval, one with a real question.
    for (const [id, ask] of [["g1", null], ["g2", "ok to land?"], ["g3", "which one?"]] as const) {
      insert(d, "tasks", {
        id, project_id: "p1", text: id, status: "review", archived: 0, description: "d", created_at: iso(NOW - 9 * H), updated_at: iso(NOW),
        review_at: iso(NOW - 5 * H), checks_at: iso(NOW - 4 * H), checks_state: "pass", delivery_commit: "abc", checks_commit: "abc", human_ask: ask,
      });
    }
    for (let i = 0; i < 220; i++) {
      const task = pick(ids);
      const kind = pick(["status", "status", "comment", "service"]);
      const content = kind === "status"
        ? pick(["backlog → todo", "todo → in_progress", "in_progress → backlog", "todo → backlog", "review → todo"])
        : pick(["note", "In attesa: x", "  Coordinatore: look", "padrone", "padronex", `Spostata su ${pick(["mac2", "pc"])}: c'era posto`, `Spostata da pc a mac2: ok`, check.BOUNCE_CURE_NOTE]);
      insert(d, "task_comments", { id: `m${i}`, task_id: task, author: pick(["system", "Ada", "topics-check"]), kind, content, created_at: iso(NOW - random(100) * H / 4) });
    }
  });
}

/** What the board owner answers, computed by the real code, for the fakes of the Rust side. */
function answers(db: Database) {
  const all = db.query("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress') AND archived = 0").all() as any[];
  const shared = createTasksShared(db, {});
  const batch = shared.buildBatch(all, { reasonsOnly: true });
  batch.nowIso = iso(NOW);
  const reasons = Object.fromEntries(all.map((r) => [r.id, shared.queueReasonOf(r, batch)]));
  const comments = db.query("SELECT content FROM task_comments").all() as { content: string }[];
  const enters = comments.flatMap((c) => ["todo", "in_progress", "backlog"].filter((st) => statusEventEnters(c.content, st as never)).map((st) => [c.content, st]));
  const waits = Object.fromEntries((db.query("SELECT * FROM tasks").all() as any[]).map((r) => [r.id, waitOnPerson({
    status: r.status, stage: r.stage, description: r.description, human_ask: r.human_ask, human_ask_class: r.human_ask_class,
  }, [], { ownerNames: [] })?.reason ?? null]));
  const asks = (db.query("SELECT human_ask AS ask FROM tasks WHERE human_ask IS NOT NULL").all() as { ask: string }[]).map((r) => r.ask.trim());
  const workingStates = ["queued", "working", "waiting", "needs_input", "failed", "starting"].filter((x) => isAgentWorking(x as never));
  return { approvalOnly: asks.filter((a) => asksOnlyApproval(a)), workingStates, askingComments: (db.query("SELECT author, content, kind FROM task_comments").all() as never[]).filter((c) => agentAskInThread([c])).map((c) => (c as { content: string }).content), board: BOARD, reasons: plain(reasons), parentStatus: Object.fromEntries(batch.parentStatus), enters, waits, ownerNames: [] as string[] };
}

const SETTING = JSON.stringify({ thresholds: { queueMovedHours: 0.01 }, checks: [{ name: "ok", command: "true" }, { name: "bad", command: "false" }, { name: "d", command: "true", tier: "daily" }], investigation: { boardId: "inv", perDay: 2 }, deadManUrl: " https://example.invalid/ping " });

describe("self-check round", () => {
  test("settings: defaults, ranges and unreadable JSON", async () => {
    for (const raw of [null, "", "nope", "null", "[]", "3", SETTING, JSON.stringify({ thresholds: { todoStuckHours: -1, cardMoves: "3", totalMoves: 2.5 }, checks: [1, null, { name: "", command: "x" }], investigation: { boardId: "", perDay: -2 }, deadManUrl: "ftp://x" })]) {
      expect(await rust("check_settings", { raw })).toEqual(plain(check.parseSettings(raw)));
    }
  });

  test("move notes name their target", async () => {
    for (const content of ["Spostata su pc: x", "Spostata da mac a pc: y", "Spostata da a a b a c: z", "Spostata su : x", "Spostata su pc", "altro", "Spostata da x a : y"]) {
      expect(await rust("move_target", { content })).toBe(check.moveTarget(content));
    }
  });

  test("forty seeded boards give the same sample, reason count and voices", async () => {
    let stuck = 0;
    const causes = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const { db, path } = board(seed);
      const probe = { reasons: 0 };
      const settings = check.parseSettings(seed % 2 ? SETTING : null);
      const sample = check.sampleTopics(db, NOW, settings.thresholds, "here", probe);
      const got = await rust("sample", { ...answers(db), db: path, now: NOW, setting: seed % 2 ? SETTING : null, localHost: "here" });
      expect(got).toEqual(plain({ sample, reasons: probe.reasons }));
      stuck += sample.stuck.length;
      for (const c of sample.stuck) causes.add(c.cause);
      const samples = [sample, { ...sample, at: NOW - 5 * 60_000 }, { ...sample, at: NOW - 20 * H }];
      expect(await rust("voices", { samples, setting: SETTING, lastAt: NOW - seed * 60_000, now: NOW, reports: [{ key: "a", outcome: "cured" }, { key: "b", outcome: "capped", note: "n" }] }))
        .toEqual(plain({
          voices: check.voices(samples, check.parseSettings(SETTING)),
          state: check.roundState([{ at: NOW - seed * 60_000 }], NOW),
          cures: check.summarizeCures([{ key: "a", outcome: "cured" }, { key: "b", outcome: "capped", note: "n" }]),
        }));
      db.close();
    }
    expect(stuck).toBeGreaterThan(200);
    expect(causes.size).toBeGreaterThan(8);
  }, 60_000);

  test("a round stores, trims, records its cures and pings", async () => {
    const make = () => {
      const made = board(3);
      insert(made.db, "topics_check_samples", { at: NOW - 8 * 24 * H, sample_json: "{}" });
      return made;
    };
    const bun = make(); const other = make();
    const reports = [{ key: "k", outcome: "cured" as const }];
    const calls: unknown[] = [];
    const settings = check.parseSettings(SETTING);
    const real = answers(bun.db);
    const round = check.createTopicsCheck({ db: bun.db, now: () => NOW, settings: () => settings, cure: () => reports, ping: async (url) => { calls.push(["ping", url]); },
      run: (async (argv: string[]) => ({ code: argv.at(-1) === "false" ? 1 : 0, stdout: "", stderr: "", timedOut: false, missing: false })) as never });
    const ticked = await round.tick();
    const got = await rust("tick", { ...real, db: other.path, now: NOW, setting: SETTING, reports, localHost: require("node:os").hostname(), proofs: { false: { code: 1 } }, pausedNotes: [] });
    expect(got.voices).toEqual(plain(ticked));
    expect(got.current).toEqual(plain(round.current()));
    expect(got.stored.map((r: any) => [r.at, JSON.parse(r.sample_json)])).toEqual((bun.db.query("SELECT at, sample_json FROM topics_check_samples ORDER BY at").all() as any[]).map((r) => [r.at, JSON.parse(r.sample_json)]));
    expect(got.stored.at(-1).sample_json).toBe((bun.db.query("SELECT sample_json FROM topics_check_samples ORDER BY at DESC").get() as any).sample_json);
    expect(got.calls).toEqual(calls);
  });
});

describe("cures", () => {
  test("the machine floors", async () => {
    for (const disk of [null, 1, 50]) for (const mem of [null, 5, 8, 20]) for (const runtime of ["cli", "native"]) {
      expect(await rust("floor", { disk, mem, floor: 10, runtime, cli: DISPATCH_MEM_FLOOR_GB, native: DISPATCH_MEM_FLOOR_NATIVE_GB })).toBe(resourceFloorActiveNow({ diskGB: () => disk, memGB: () => mem, diskFloorGB: () => 10, runtime: () => runtime }));
    }
  });

  test("the same calls on the board, in the same order, for seeded boards over two rounds", async () => {
    const outcomes = new Set<string>();
    for (let seed = 1; seed <= 30; seed++) {
      const make = () => board(seed);
      const bun = make(); const other = make();
      const settings = check.parseSettings(JSON.stringify({ investigation: { boardId: seed % 5 ? "inv" : "", perDay: seed % 4 * 3 }, thresholds: { silentNodeHours: 1e9 } }));
      for (const made of [bun, other]) {
        insert(made.db, "tasks", { id: "old-inv", project_id: "inv", text: "t", status: "backlog", claude_task_id: "topics-check:2026-11-20:unknown:c1", created_at: iso(NOW - 48 * H), updated_at: iso(NOW) });
      }
      const sample = check.sampleTopics(bun.db, NOW, settings.thresholds, "here");
      const causes = ["offline", "seats", "hung-node", "missed-run", "parent-idle", "unknown", "resources", "memory", "plan", "attempts", "working-idle", "spend", "chain-parked", "no-project"];
      sample.stuck = (bun.db.query("SELECT id FROM tasks WHERE project_id != 'inv'").all() as { id: string }[]).map((r, i) => ({ id: r.id, status: "todo" as const, hours: 3, cause: causes[(i + seed) % causes.length] as never }));
      // A wait investigated and closed before: it comes back as a comment on that card, never as a new one.
      for (const made of [bun, other]) for (const c of sample.stuck.filter((c, i) => i % 2 === 0 && ["resources", "chain-parked", "parent-idle"].includes(c.cause))) {
        const key = c.cause === "resources" ? "resources:local" : `${c.cause}:${c.id}`;
        insert(made.db, "tasks", { id: `closed-${c.id}`, project_id: "inv", text: "t", status: "done", fingerprint: `topics-check:${key}`, claude_task_id: null, created_at: iso(NOW - 72 * H), updated_at: iso(NOW) });
      }
      const silence = seed % 2 ? "memory: waiting is normal" : null;
      const rows = bun.db.query("SELECT * FROM tasks").all() as any[];
      const tasks = Object.fromEntries(rows.map((r) => [r.id, {
        id: r.id, projectId: r.project_id, status: r.status, machineId: r.machine_id, assignedTo: r.assigned_to, stayLocal: !!r.stay_local,
        dispatchState: r.dispatch_state, dispatchError: r.dispatch_error, waitOnPerson: r.human_ask ? { reason: "question" } : null, stage: r.stage,
        scheduled: r.scheduled_at, parentTaskId: r.parent_task_id, blockedByTaskId: r.blocked_by_task_id,
      }]));
      const calls: unknown[] = [];
      const live = new Map(Object.entries(plain(tasks) as Record<string, any>));
      const svc = {
        get: (id: string) => (live.has(id) ? { task: { ...live.get(id) } } : null),
        update: (input: any) => { calls.push(["update", input]); const t = { ...live.get(input.taskId), ...input.patch }; live.set(input.taskId, t); return t; },
        release: (input: any) => { calls.push(["release", input]); return { ...live.get(input.taskId) }; },
        create: (input: any) => { calls.push(["create", input]); return { id: "new-card" }; },
        addComment: (input: any) => { calls.push(["comment", input]); },
        findOpenTwin: () => null, findDuplicates: () => [],
      };
      const openBreakers = ["mac2"].slice(0, seed % 2);
      // The only direct write of the cures is the task owner's: recorded here as the call it becomes.
      const spy = new Proxy(bun.db, { get: (d, p) => (p === "query" ? (sql: string) => (sql.startsWith("UPDATE tasks SET node_run_open") ? { run: (id: string) => calls.push(["closeRun", id]) } : d.query(sql)) : Reflect.get(d, p)) });
      const cures = createCures({
        db: spy, svc: svc as never, now: () => NOW, reassign: (t) => { calls.push(["reassign", t.id]); return true; }, emit: (t) => calls.push(["emit", t.id]),
        breaker: { failure: (m: string) => calls.push(["failure", m]), isOpen: (m: string) => openBreakers.includes(m) } as never,
        resourceFloorActive: () => seed % 3 !== 0,
        memorySilence: () => silence,
      });
      const second = { ...sample, at: NOW + 5 * 60_000 };
      const rounds = [cures.run(sample, settings.thresholds, settings.investigation), cures.run(second, settings.thresholds, settings.investigation)];
      const daily = cures.openDaily(settings.investigation, "title", "body");
      const perf = cures.openPerf(settings.investigation, { key: "lag:x", title: "t", body: "b" });
      const got = await rust("cures", {
        ...answers(other.db), db: other.path, now: NOW, setting: JSON.stringify({ investigation: { boardId: seed % 5 ? "inv" : "", perDay: seed % 4 * 3 } }),
        samples: [sample, second], tasks: plain(tasks), openBreakers, floorActive: seed % 3 !== 0, silence, wakeFailThreshold: WAKE_FAIL_THRESHOLD,
        workingStates: ["queued", "working", "waiting", "needs_input", "failed", "starting"].filter((x) => isAgentWorking(x as never)), parkedStopped: PARKED_STOPPED,
      });
      expect(got.calls).toEqual(plain(calls));
      expect({ rounds: got.rounds, daily: got.daily, perf: got.perf }).toEqual(plain({ rounds, daily, perf }));
      for (const r of rounds.flat()) outcomes.add(r.outcome);
    }
    expect([...outcomes].sort()).toEqual(["capped", "cured", "investigated", "off", "skipped"]);
  }, 60_000);

  /**
   * A queued parent `p` with its steps, read and cured by both sides. `idle`: the steps called parent-idle;
   * `cards`: the investigation cards born for them (a create is idempotent on its key).
   *
   * @covers KANBAN-PARENT-WAIT-01
   */
  async function parentRound(parent: Record<string, string | number | null>, steps: string[] = ["s"], note?: string) {
    const made = database((d) => {
      d.run("UPDATE app_settings SET auto_dispatch = 1");
      insert(d, "board_settings", { project_id: "p1", dispatch_paused: 0 });
      const old = { project_id: "p1", archived: 0, created_at: iso(NOW - 5 * H), updated_at: iso(NOW - 5 * H) };
      insert(d, "tasks", { ...old, id: "p", text: "c", status: "todo", ...parent });
      insert(d, "tasks", { ...old, id: "merge", text: "c", status: "review" });
      for (const id of steps) insert(d, "tasks", { ...old, id, text: "c", status: "todo", parent_task_id: "p" });
      if (note) insert(d, "task_comments", { id: "w", task_id: "p", author: "agent", kind: "comment", content: note, created_at: iso(NOW - H) });
    });
    const settings = check.parseSettings(JSON.stringify({ investigation: { boardId: "inv", perDay: 9 } }));
    const taken = check.sampleTopics(made.db, NOW, settings.thresholds, "here");
    expect(await rust("sample", { ...answers(made.db), db: made.path, now: NOW, setting: null, localHost: "here" })).toMatchObject({ sample: { stuck: plain(taken.stuck) } });
    const idle = taken.stuck.filter((c) => c.cause === "parent-idle");
    const tasks = Object.fromEntries((made.db.query("SELECT * FROM tasks").all() as any[]).map((r) => [r.id, { id: r.id, projectId: r.project_id, status: r.status, parentTaskId: r.parent_task_id }]));
    const calls: unknown[][] = [];
    const svc = {
      get: (id: string) => (tasks[id] ? { task: tasks[id] } : null),
      create: (input: unknown) => { calls.push(["create", input]); return { id: "new-card" }; },
      addComment: (input: unknown) => { calls.push(["comment", input]); },
      update: () => null, release: () => null, findOpenTwin: () => null, findDuplicates: () => [],
    };
    const sample = { ...taken, stuck: idle };
    createCures({ db: made.db, svc: svc as never, now: () => NOW, reassign: () => true, emit: () => {} }).run(sample, settings.thresholds, settings.investigation);
    const got = await rust("cures", {
      ...answers(made.db), db: made.path, now: NOW, setting: JSON.stringify({ investigation: { boardId: "inv", perDay: 9 } }), samples: [sample], tasks,
      openBreakers: [], floorActive: false, wakeFailThreshold: WAKE_FAIL_THRESHOLD, workingStates: [], parkedStopped: PARKED_STOPPED,
    });
    const born = (all: unknown[][]) => new Set(all.filter((c) => c[0] === "create").map((c) => (c[1] as { idempotencyKey: string }).idempotencyKey).filter((key) => key.includes(":parent-idle:"))).size;
    expect(born(got.calls)).toBe(born(calls));
    return { idle: idle.map((c) => c.id).sort(), cards: born(got.calls) };
  }

  test("a parent in a declared wait that has not expired is idle for neither", async () => {
    for (const wait of [
      { wait_reason: "a six-day measure", dispatch_deferred_until: iso(NOW + 48 * H) },
      { wait_reason: "rosso ereditato da main: unit-ci" }, // allow-italian: the reason the board writes
      { blocked_by_task_id: "merge" },
      { work_held_at: iso(NOW - H), work_hold_reason: "load" },
    ]) expect(await parentRound(wait)).toEqual({ idle: [], cards: 0 });
  });

  test("an expired wait is idle again for both: one card", async () => {
    const note = "In attesa: a six-day measure"; // allow-italian: the wait note the board writes
    expect(await parentRound({ wait_reason: "a six-day measure", dispatch_deferred_until: iso(NOW - H), dispatch_state: "waiting" }, ["s"], note)).toEqual({ idle: ["s"], cards: 1 });
  });

  test("two steps of one idle parent open one card on both", async () => {
    expect(await parentRound({}, ["s1", "s2"])).toEqual({ idle: ["s1", "s2"], cards: 1 });
  });

  test("a delivery waiting for CI is left alone by both", async () => {
    const fill = (d: Database) => insert(d, "tasks", { id: "ci", project_id: "p", text: "t", status: "in_progress", review_wait_key: "entry", review_wait_until: iso(NOW + H) });
    const bun = database(fill); const other = database(fill);
    const task = { id: "ci", projectId: "p", status: "in_progress" };
    const calls: unknown[] = [];
    const svc = { get: () => ({ task }), release: (input: unknown) => { calls.push(["release", input]); return task; }, addComment: (input: unknown) => { calls.push(["comment", input]); } };
    const sample = { at: NOW, todo: 0, machines: [], moves: [], stuck: [{ id: "ci", status: "in_progress" as const, hours: 3, cause: "unknown" as const }] };
    const settings = check.parseSettings(null);
    const reports = createCures({ db: bun.db, svc: svc as never, now: () => NOW, reassign: () => true, emit: () => {} }).run(sample, settings.thresholds, settings.investigation);
    const got = await rust("cures", {
      ...answers(other.db), db: other.path, now: NOW, setting: null, samples: [sample], tasks: { ci: task }, openBreakers: [], floorActive: false,
      wakeFailThreshold: WAKE_FAIL_THRESHOLD, workingStates: [], parkedStopped: PARKED_STOPPED,
    });
    expect(reports).toEqual([]);
    expect(calls).toEqual([]);
    expect(got.rounds).toEqual([[]]);
    expect(got.calls.filter((c: unknown[]) => c[0] === "release")).toEqual([]);
  });
});

describe("daily reading", () => {
  test("the line that explains a memory wait", async () => {
    for (const measurable of [true, false]) for (const heldGB of [null, 0.4, 6, 7.04, 14, 40]) for (const runtime of ["cli", "topics"]) for (const agentsWorking of [0, 3]) {
      const held = { measurable, latestGB: heldGB, heldGB, coveredMs: 0 };
      expect(await rust("memory_silence", { measurable, held: heldGB, cli: runtime === "cli", agents: agentsWorking, floor: runtime === "cli" ? DISPATCH_MEM_FLOOR_GB : DISPATCH_MEM_FLOOR_NATIVE_GB, reservation: reservationForRuntime(runtime === "cli") }))
        .toBe(memorySilenceReason({ held, agentsWorking, runtime: () => runtime }));
    }
  });

  test("settings, signatures and verdicts", async () => {
    for (const raw of [null, "x", "null", JSON.stringify({ dailyHour: 24, dailyModel: " m ", perfLogs: ["a", "", " ", 3], ciRepo: " o/r " }), JSON.stringify({ dailyHour: 0 })]) {
      expect(await rust("daily_settings", { raw })).toEqual(plain(daily.parseDailySettings(raw)));
    }
    for (const [title, detail] of [["read /home/a/b.txt failed", "id 123e4567-e89b-12d3-a456-426614174000 port :5432 after 30 ms, 4.5GB"], ["'x' and \"y\" and `z` it's", "deadbeefdeadbeef 20261122"], ["C:\\a\\b  c\n d", null], ["t".repeat(100), "d".repeat(150)]] as const) {
      expect(await rust("signature", { category: "c", title, detail })).toBe(daily.errorSignature("c", title, detail));
    }
    for (const answer of ["GREEN: ok", "\n  red - bad  \nmore", "Red", "redish", "green:", "maybe", "", "RED: " + "y".repeat(300)]) {
      expect(await rust("verdict", { answer })).toEqual(daily.parseVerdict(answer));
    }
  });

  const fill = (d: Database) => {
    for (const [i, [age, title, level]] of ([[1, "new boom 1000000", "error"], [2, "new boom 2000000", "error"], [3, "old one", "error"], [48, "old one", "error"], [5, "fine", "info"], [200, "ancient", "info"]] as const).entries()) {
      insert(d, "activity_log", { id: i + 1, timestamp: iso(NOW - age * H), level, category: "srv", title, detail: null });
    }
    insert(d, "scheduled_jobs", { id: "j1", name: "backup", enabled: 1, shadow: 0 });
    insert(d, "scheduled_jobs", { id: "j2", name: "ok", enabled: 1, shadow: 0 });
    insert(d, "scheduled_job_runs", { id: "r1", job_id: "j1", status: "error", reason: "disk", created_at: iso(NOW - H) });
  };

  test("the reading: claim, prompt, verdicts, cards, unreachable model, once a day", async () => {
    const serverLog = join(root, "server.log");
    writeFileSync(serverLog, `${iso(NOW - H)} [LOAD-TOP] x\n`);
    const setting = JSON.stringify({ checks: [{ name: "ok", command: "true", tier: "daily" }, { name: "no", command: "false", tier: "daily" }], perfLogs: [serverLog], investigation: { boardId: "inv", perDay: 1 } });
    for (const [answer, askError, hour, language] of [["GREEN: fine", null, 8, null], ["RED: broken", null, 8, "it"], ["perhaps", null, 8, ""], [null, "down", 8, "en"], ["RED: x", null, 3, null]] as const) {
      const bun = database(fill); const other = database(fill);
      const calls: unknown[] = [];
      const settings = () => ({ daily: daily.parseDailySettings(setting), language, checkRaw: check.parseSettings(setting) });
      const now = new Date(NOW).setUTCHours(hour);
      const day = daily.dayKey(now);
      const zone = require("../../../server/lib/device-time-zone").zonedParts(now);
      const deps: daily.DailyDeps = {
        now: () => now, settings,
        ask: async (p, model) => { calls.push(["ask", p, daily.modelFor("claude-code", model) ?? null]); if (answer === null) throw new Error(askError!); return answer; },
        run: (async (argv: string[]) => ({ code: argv.at(-1) === "false" ? 1 : 0, stdout: "", stderr: "", timedOut: false, missing: false })) as never,
        openCard: (_inv, title, body) => { calls.push(["daily", title, body]); return { outcome: "capped", cardId: null }; },
        openCure: (_inv, f) => { calls.push(["perf", f.key, f.title, f.body]); return { outcome: "opened", cardId: "c1" }; },
      };
      const verdict = await daily.runDaily(bun.db, deps);
      const args = { db: other.path, now, setting, language, hour: zone.hour, day, answer, askError, provider: "claude-code", cards: true, home: join(root, "nohome"), proofs: { false: { code: 1 } } };
      const got = await rust("run_daily", args);
      expect(got.verdict).toEqual(plain(verdict));
      expect(got.stored).toEqual(plain(daily.readLatestVerdict(bun.db)));
      expect(got.calls).toEqual(plain(calls));
      expect((await rust("run_daily", args)).verdict).toBeNull();
      expect(await rust("daily_reads", { db: other.path, now, proofNames: ["ok"] })).toEqual(plain({
        errors: daily.newErrorSignatures(bun.db, now), jobs: daily.jobsWithoutProof(bun.db, ["ok"]), latest: daily.readLatestVerdict(bun.db),
      }));
    }
  });
});

describe("performance voices", () => {
  const lag = (ago: number, ms: number, load: number, cpu: string, under?: string) => {
    const at = iso(NOW - ago * 60_000);
    return `${at} [LAG] loop stopped ${ms}ms (x) load1=${load} rss=1 cpu=${cpu}\n${under ? `${at} [LAG-PROFILE] samples | under: ${under}\n` : ""}`;
  };
  const summary = (ago: number, pl: string, n: number, w: number, h: number[], shell = "tauri") =>
    `[client-trace] ${iso(NOW - ago * 60_000)} cl pane-attach inp-summary ${JSON.stringify({ shell, pl, n, s: 3, w, h })}\n`;
  const flat = (v: number) => Array(14).fill(v);

  test("lag, overload, load snapshots, clicks and memory", async () => {
    const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("");
    const logs = [
      "",
      many(4, (i) => lag(i + 1, 4000, 3, "3500ms", "routes/topics.ts 80%, route-table.ts 90%")) + many(3, (i) => lag(i + 20, 5000, 3, "?", "task-dispatcher-tick.ts 40%, loadTopics 90%")),
      many(12, (i) => `launchd: ${lag(i + 1, 1500 + i, 5, "1400ms", ["reattach.ts 10%", "system-health.ts 20%", "nothing 5%"][i % 3])}`),
      many(25, (i) => lag(i + 1, 2000, 30 + (i % 7), "+1900ms", i % 2 ? "schedule/engine.ts 50%" : undefined)),
      many(25, (i) => lag(i + 1, 20_000, 30, "10ms")) + many(25, (i) => lag(1500 + i, 2000, 30, "10ms")),
      many(22, (i) => `${iso(NOW - i * 60_000)} [LOAD-TOP] group ${i}\n`),
      summary(10, "a", 40, 100, flat(1)) + summary(5, "a", 60, 3500, flat(1)) + summary(4, "b", 30, 90, flat(0), "other") + "[client-trace] x cl pane-attach inp-summary {cut",
      summary(10, "a", 100, 250, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 80, 0, 0, 0]),
      summary(10, "a", 100, 100, flat(0)) + summary(10, "b", 2000, 100, [90, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    ];
    const reading = (ago: number, totalMB: unknown) => JSON.stringify({ at: iso(NOW - ago * H), totalMB });
    const memories = ["", [reading(20, 1000), reading(1, 2600), reading(40, 10), "{cut", reading(10, "big")].join("\n"), [reading(1, 3000), reading(20, 2900)].join("\n")];
    let found = 0;
    for (const serverLog of logs) for (const memoryLog of memories) {
      const want = perf.perfFindings({ serverLog, memoryLog, now: NOW });
      found += want.length;
      expect(await rust("perf", { serverLog, memoryLog, now: NOW })).toEqual(plain(want));
    }
    expect(found).toBeGreaterThan(10);
  });

  test("profile keys and the tail of a log", async () => {
    for (const profile of ["route: topics (loadTopics)", "worktree-gc planRoot", "keep-awake/vacuum", "()", "--", "a (b) c"]) {
      expect(await rust("profile_key", { profile })).toBe(perf.profileKey(profile));
    }
    const path = join(root, "big.log");
    const filler = `${iso(NOW - 2 * H)} nothing ${"z".repeat(200)}\n`;
    writeFileSync(path, `${iso(NOW - 80 * H)} [LAG] ancient\n${filler.repeat(30_000)}${iso(NOW - H)} [LAG] one\n${filler}${iso(NOW)} inp-summary two`);
    for (const p of [path, join(root, "absent.log")]) expect(await rust("log_tail", { path: p, now: NOW })).toBe(await perf.readLogTail(p, NOW));
  }, 30_000);

  test("CI abstentions", async () => {
    const github = {
      "repos/o/r/actions/runs?branch=main&event=push&status=completed&per_page=1": JSON.stringify({ workflow_runs: [{ head_sha: "abcdef0123456789" }] }),
      "repos/o/r/commits/abcdef0123456789/check-runs?per_page=100": JSON.stringify({ check_runs: [{ id: 1, output: { annotations_count: 3 } }, { id: 2, output: { annotations_count: 0 } }, { id: 3 }] }),
      "repos/o/r/check-runs/1/annotations": JSON.stringify([{ annotation_level: "warning", title: "Boot NON misurato" }, { annotation_level: "warning", title: "Boot NON misurato" }, { annotation_level: "notice", title: "non eseguito" }, { annotation_level: "warning", title: "altro" }]),
    };
    const gh = async (path: string) => { const v = (github as Record<string, string>)[path]; if (v === undefined) throw new Error("github 404"); return v; };
    for (const repo of ["o/r", "bad repo", "o/none", ""]) expect(await rust("ci", { repo, github })).toEqual(plain(await perf.ciAbstentions(repo, gh)));
  });
});
