/**
 * @covers RUSTSRV-05
 * The g4 modules (settings, daemon state, data folders, process helpers)
 * against Bun on the same inputs. Every file lives under a temp folder.
 *
 *   bun test ./parity/g4.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bunSide, startDriver, type Answer } from "./harness";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

// Six builds share the machine: a slow hook is not a failure.
setDefaultTimeout(60_000);

const REPO = resolve(import.meta.dir, "..", "..", "..");
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "g4-parity-")));
const HOME = join(ROOT, "home");
mkdirSync(HOME, { recursive: true });
// Before any module of the server is imported: some read these once.
process.env.HOME = HOME;
process.env.DATA_DIR = join(ROOT, "data");
process.env.TOPICS_HOME = join(ROOT, "topics-home");
delete process.env.TOPICS_DATA_DIR;
delete process.env.APP_DATA_DIR;

const server = <T>(path: string): Promise<T> => import(join(REPO, path)) as Promise<T>;
const dataDir = await server<typeof import("../../../scripts/lib/state/data-dir")>("scripts/lib/state/data-dir.ts");
const atomic = await server<typeof import("../../../scripts/lib/state/atomic-write")>("scripts/lib/state/atomic-write.ts");
const canonical = await server<typeof import("../../../server/lib/canonical-project-path")>("server/lib/canonical-project-path.ts");
const channels = await server<typeof import("../../../server/services/channels-db-path")>("server/services/channels-db-path.ts");
const identity = await server<typeof import("../../../server/lib/project-identity")>("server/lib/project-identity.ts");
const board = await server<typeof import("../../../shared/board")>("shared/board.ts");
const app = await server<typeof import("../../../server/services/app-settings")>("server/services/app-settings.ts");
const dbModule = await server<typeof import("../../../scripts/lib/db/db")>("scripts/lib/db/db.ts");
const types = await server<typeof import("../../../shared/types")>("shared/types.ts");
const worktreeSettings = await server<typeof import("../../../shared/worktree-settings")>("shared/worktree-settings.ts");
const memGate = await server<typeof import("../../../shared/memory-gate-settings")>("shared/memory-gate-settings.ts");
const rootSetting = await server<typeof import("../../../server/lib/worktree-root-setting")>("server/lib/worktree-root-setting.ts");
const boot = await server<typeof import("../../../server/lib/boot-timer-delay")>("server/lib/boot-timer-delay.ts");
const childEnv = await server<typeof import("../../../scripts/lib/bridge/child-env")>("scripts/lib/bridge/child-env.ts");
const quiet = await server<typeof import("../../../scripts/lib/db/quiet-mode")>("scripts/lib/db/quiet-mode.ts");
const warn = await server<typeof import("../../../server/lib/warn-throttled")>("server/lib/warn-throttled.ts");
const busy = await server<typeof import("../../../server/lib/sqlite-busy")>("server/lib/sqlite-busy.ts");
const profiles = await server<typeof import("../../../server/lib/agent-profiles")>("server/lib/agent-profiles.ts");
const workspace = await server<typeof import("../../../server/lib/agent-workspace")>("server/lib/agent-workspace.ts");
const resends = await server<typeof import("../../../server/lib/resend-count")>("server/lib/resend-count.ts");
const instance = await server<typeof import("../../../scripts/lib/instance-files")>("scripts/lib/instance-files.ts");
const tail = await server<typeof import("../../../server/lib/file-tail")>("server/lib/file-tail.ts");
const low = await server<typeof import("../../../server/lib/low-priority")>("server/lib/low-priority.ts");
const zones = await server<typeof import("../../../server/lib/device-time-zone")>("server/lib/device-time-zone.ts");
const images = await server<typeof import("../../../server/services/image-shape")>("server/services/image-shape.ts");
const pathEnv = await server<typeof import("../../../scripts/lib/path-env")>("scripts/lib/path-env.ts");
const native = await server<typeof import("../../../server/lib/native-parity")>("server/lib/native-parity.ts");
const slash = await server<typeof import("../../../server/lib/slash-command-source")>("server/lib/slash-command-source.ts");
const thinking = await server<typeof import("../../../server/lib/thinking-generation")>("server/lib/thinking-generation.ts");
const daemon = await server<typeof import("../../../scripts/lib/state/daemon-state")>("scripts/lib/state/daemon-state.ts");
const hooks = await server<typeof import("../../../server/services/lifecycle-hooks")>("server/services/lifecycle-hooks.ts");

let driver: ReturnType<typeof startDriver>;
let db: Database;
let dbPath: string;

beforeAll(() => {
  driver = startDriver({ HOME });
  db = dbModule.initDatabase(REPO, join(ROOT, "state"));
  dbPath = db.filename;
  if (!dbPath.startsWith(ROOT)) throw new Error(`the test database is outside its temp folder: ${dbPath}`);
}, 600_000);

afterAll(() => {
  driver?.stop();
  dbModule.closeDatabase();
  rmSync(ROOT, { recursive: true, force: true });
}, 120_000);

const rust = (fn: string, ...args: unknown[]): Promise<Answer> => driver.call(fn, ...args);
const ok = async (fn: string, ...args: unknown[]): Promise<any> => {
  const answer = await rust(fn, ...args);
  if ("error" in answer) throw new Error(`${fn}: ${answer.error}`);
  return answer.ok;
};
const same = async (fn: string, args: unknown[], bun: () => unknown) => expect(await rust(fn, ...args)).toEqual(bunSide(bun));

/** Run with exactly these variables set over the current environment. */
function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    return run();
  } finally {
    for (const k of Object.keys(vars)) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
}

const dir = (...parts: string[]) => {
  const d = join(ROOT, ...parts);
  mkdirSync(d, { recursive: true });
  return d;
};
const file = (path: string, data: string | Uint8Array) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
  return path;
};

describe("data folders and paths", () => {
  test("every rule of data-dir for a grid of environments", async () => {
    const repo = join(ROOT, "repo");
    const values: Array<Record<string, string>> = [
      {},
      { TOPICS_DATA_DIR: "/x/state" },
      { DATA_DIR: "/x//data/../d/" },
      { TOPICS_DATA_DIR: "", DATA_DIR: "rel/./data" },
      { TOPICS_STATE_ROOT: "/release/state" },
      { TOPICS_STATE_ROOT: "/release/state", NODE_ENV: "test" },
      { TOPICS_SECRETS_DIR: "/pinned" },
      { TOPICS_SECRETS_DIR: "/pinned", DATA_DIR: "/y" },
      { TOPICS_HOME: "/h/.t/", APP_DATA_DIR: "/a" },
      { NODE_ENV: "test", DATA_DIR: join(repo, "data") },
      { NODE_ENV: "test", DATA_DIR: repo },
      { NODE_ENV: "test", DATA_DIR: repo + "-sibling" },
    ];
    for (const env of values) {
      for (const main of ["", "/r/a.test.ts", "/r/a.spec.mjs", "/r/server.ts"]) {
        const args = [repo, repo, HOME, env, main];
        const state = dataDir.stateDirTarget(repo, env, main);
        let live: string | null = null;
        try { dataDir.assertNotLiveStateUnderTest(state, repo, env, main); } catch (e) { live = (e as Error).message; }
        expect(await ok("data_dir.all", ...args)).toEqual({
          topicsHome: daemon.topicsHome(env, HOME),
          isTest: dataDir.isTestProcess(env, main),
          stateTarget: state,
          live,
          data: dataDir.resolveDataDir(state, env),
          secrets: dataDir.resolveSecretsDir(state, env, main),
          envData: dataDir.envDataDir(env) ?? null,
          appData: dataDir.resolveAppDataDir({ env, home: HOME }),
          roots: dataDir.appDataRoots({ env, home: HOME }),
          liveName: dataDir.LIVE_DB_NAME,
          retiredName: dataDir.RETIRED_DB_NAME,
        });
      }
    }
  });

  test("resolve_state_dir: writable, unwritable and refused", async () => {
    const writable = join(ROOT, "rs", "w");
    expect(await ok("data_dir.resolve_state_dir", writable, "/nowhere", HOME, {}, "")).toBe(writable);
    expect(existsSync(writable)).toBe(true);
    // A folder that cannot be made: under a file.
    const blocked = join(file(join(ROOT, "rs", "plain"), "x"), "inside");
    const fallback = await ok("data_dir.resolve_state_dir", blocked, "/nowhere", HOME, {}, "");
    // Bun reads the home folder once per process: a child with the temp HOME answers.
    const run = spawnSync("bun", ["-e", `import { resolveStateDir } from ${JSON.stringify(join(REPO, "scripts/lib/state/data-dir.ts"))}; process.stdout.write(resolveStateDir(${JSON.stringify(blocked)}, {}))`],
      { env: { PATH: process.env.PATH!, HOME }, cwd: ROOT });
    expect(fallback).toBe(run.stdout.toString());
    expect(fallback).toBe(join(HOME, ".topics", "app-data"));
    const live = join(ROOT, "rs", "repo");
    const refused = await rust("data_dir.resolve_state_dir", live, live, HOME, { NODE_ENV: "test" }, "");
    expect(refused).toEqual(bunSide(() => dataDir.assertNotLiveStateUnderTest(live, live, { NODE_ENV: "test" }, "")));
  });

  test("atomic write: content, mode, no leftovers, temp name shape", async () => {
    const d = dir("atomic");
    const a = join(d, "bun"), b = join(d, "rust");
    atomic.writeFileAtomic(a, "one", { mode: 0o640 });
    await ok("atomic_write.write", b, "one", 0o640);
    expect(statSync(b).mode).toBe(statSync(a).mode);
    atomic.writeFileAtomic(a, "two");
    await ok("atomic_write.write", b, "two");
    expect([readFileSync(b, "utf-8"), statSync(b).mode]).toEqual([readFileSync(a, "utf-8"), statSync(a).mode]);
    const target = dir("atomic", "is-a-folder");
    expect("error" in bunSide(() => atomic.writeFileAtomic(target, "x"))).toBe(true);
    expect("error" in (await rust("atomic_write.write", target, "x"))).toBe(true);
    expect(readdirSync(d).sort()).toEqual(["bun", "is-a-folder", "rust"]);
    expect(await ok("atomic_write.temp", "/s/file.json")).toMatch(/^\/s\/file\.json\.tmp\.\d+\.\d{13}\.\d+$/);
  });

  test("canonical project path and channels db", async () => {
    const real = dir("proj", "real");
    symlinkSync(real, join(ROOT, "proj", "link"));
    for (const p of ["", "   ", "~", "~/", "~/projects/a/", "~/projects/../projects/a", "~x", "/", "///", join(ROOT, "proj", "link") + "//", `  ${real}  `,
      `\uFEFF${real}`, `${real}\u0085`, "/does/not/exist///"]) {
      await same("paths.canonical", [p, homedir()], () => canonical.canonicalProjectPath(p));
    }
    for (const env of [{}, { JARVIS_CHANNELS_DB: "  " }, { JARVIS_CHANNELS_DB: " /c.sqlite " }, { JARVIS_CHANNELS_DB: "\u0085/c\u0085" }]) {
      await same("paths.channels_db", [env, homedir()], () => channels.channelsDbPath(env));
    }
  });

  test("project identity: both names, unknown ids, a schema without projects", async () => {
    const path = join(ROOT, "identity.sqlite");
    const own = new Database(path);
    own.run("create table projects (id text primary key, path text)");
    const alpha = "/w/alpha", beta = "/w/beta";
    own.run("insert into projects values ('uuid-a', ?), ('uuid-b', ?)", [alpha, beta]);
    const ids = { [alpha]: board.projectIdForPath(alpha), [beta]: board.projectIdForPath(beta) };
    const asked = ["uuid-a", ids[alpha], ids[beta], "uuid-b", "nobody", "nobody"];
    const resolver = identity.createProjectIdentityResolver(own);
    await same("project_identity.resolve", [path, ids, asked], () => asked.map(resolver));
    const store = { "uuid-a": alpha };
    for (const id of [ids[alpha], ids[beta], "zzz"]) {
      await same("project_identity.path_of", [path, ids, id, store], () => identity.projectPathOfAnyId(own, (s) => (store as any)[s], id));
    }
    await same("project_identity.placeholders", [path, ids, ids[alpha]], () => identity.projectAliasPlaceholders(identity.canonicalProjectIdentity(own, ids[alpha]!)));
    own.close();
    const bare = join(ROOT, "bare.sqlite");
    const none = new Database(bare);
    none.run("create table other (x)");
    await same("project_identity.resolve", [bare, {}, ["p"]], () => ["p"].map(identity.createProjectIdentityResolver(none)));
    none.close();
  });
});

const SETTING_ROWS: Array<Record<string, unknown>> = [
  {},
  {
    ai_provider: "openai", claude_model: "m-1", claude_max_tokens: 2048, claude_effort: "high", openai_model: "o", openai_max_tokens: 0,
    codex_approval_mode: "full-access", claude_code_enabled: 0, output_language: " IT ", discord_presence_enabled: 1, discord_detail_level: "DETAILED",
    agent_runtime: "jcode", keep_awake_enabled: 0, pre_job_awake_minutes: 45, schedule_wake_enabled: 2, worktree_max_per_project: 9999,
    worktree_disk_floor_gb: 2.5, cargo_target_mode: "per-worktree", gc_foreign: "OFF", worktree_abandon_days: 0, claude_worktree_hooks: "off",
    command_max_minutes: 2000.7, mem_gate_pressure_level: 1, mem_gate_free_mb: 70000, task_subagent_model: " Opus ", session_default_fast: 1,
    owner_names_json: '["x"]', reserved_ask_classes_json: "money", worktree_root: "/srv/trees/", dock_count: "3",
  },
  {
    ai_provider: "", claude_model: "", codex_approval_mode: "nope", output_language: "fr", discord_detail_level: "x", agent_runtime: "typo",
    command_max_minutes: -1, worktree_root: "   ", cargo_target_mode: "", task_subagent_model: "stale", agent_runtime_x: undefined,
    owner_names_json: '["Ada"," ada ","",3,"José"]', reserved_ask_classes_json: '["money","x","visual","money"]',
  },
  { agent_runtime: "  ", claude_max_tokens: -3, pre_job_awake_minutes: -5, command_max_minutes: 0, worktree_root: "relative", owner_names_json: "Ada, ada , José", reserved_ask_classes_json: " visual , PUBLIC,x" },
];

const SETTING_ENVS: Array<Record<string, string>> = [
  {},
  {
    AI_PROVIDER: "claude", CLAUDE_MODEL: "env-m", CLAUDE_CODE_MODEL: "legacy", CLAUDE_MAX_TOKENS: " 12abc", OPENAI_MODEL: "om",
    OPENAI_MAX_TOKENS: "zzz", CODEX_MODEL: "c", MUSE_MODEL: "u", CLAUDE_CODE_PERMISSION_MODE: "plan", MUSE_APPROVAL_MODE: "auto",
    CODEX_APPROVAL_MODE: "bad", CLAUDE_CODE_ENABLED: "true", TOPICS_AGENT_RUNTIME: " CLI ", TOPICS_WORKTREE_ABANDON_DAYS: "0x20",
  },
  { CLAUDE_MODEL: "env-m", CLAUDE_CODE_ENABLED: "1", TOPICS_AGENT_RUNTIME: "", TOPICS_WORKTREE_ABANDON_DAYS: "  ", MUSE_APPROVAL_MODE: "x" },
  { TOPICS_WORKTREE_ABANDON_DAYS: "Infinity", TOPICS_AGENT_RUNTIME: "nonsense", CLAUDE_MAX_TOKENS: "" },
  { TOPICS_WORKTREE_ABANDON_DAYS: "3.6" },
];

const RESOLVER_ENV = [...new Set(SETTING_ENVS.flatMap(Object.keys))];

function setRow(target: Database, row: Record<string, unknown>) {
  target.run("delete from app_settings");
  const entries = Object.entries(row).filter(([, v]) => v !== undefined);
  const cols = ["id", ...entries.map(([k]) => k)];
  target.query(`insert into app_settings (${cols.join(",")}) values (${cols.map(() => "?").join(",")})`).run(1, ...(entries.map(([, v]) => v) as any[]));
}

/** What the fake `SettingsRules` answers, taken from Bun's own rules. */
function rules(settings: any) {
  const d = (range: { min: number; max: number }, fallback: number) => ({ ...range, default: fallback });
  const w = worktreeSettings, m = memGate;
  const raw = settings.worktreeRoot;
  return {
    CargoTargetMode: w.CARGO_TARGET_MODES, GcForeign: w.GC_FOREIGN_MODES, ClaudeWorktreeHooks: w.CLAUDE_WORKTREE_HOOK_MODES,
    defaults: { CargoTargetMode: w.DEFAULT_CARGO_TARGET_MODE, GcForeign: w.DEFAULT_GC_FOREIGN_MODE, ClaudeWorktreeHooks: w.DEFAULT_CLAUDE_WORKTREE_HOOK_MODE },
    dials: {
      WorktreeMaxPerProject: d(w.WORKTREE_MAX_PER_PROJECT_RANGE, w.DEFAULT_WORKTREE_MAX_PER_PROJECT),
      WorktreeDiskFloorGb: d(w.WORKTREE_DISK_FLOOR_RANGE, w.DEFAULT_WORKTREE_DISK_FLOOR_GB),
      WorktreeQuarantineDays: d(w.WORKTREE_QUARANTINE_DAYS_RANGE, w.DEFAULT_WORKTREE_QUARANTINE_DAYS),
      WorktreeAbandonDays: d(w.WORKTREE_ABANDON_DAYS_RANGE, w.DEFAULT_WORKTREE_ABANDON_DAYS),
      MemGatePressureLevel: d(m.MEM_GATE_PRESSURE_LEVEL_RANGE, m.DEFAULT_MEM_GATE_PRESSURE_LEVEL),
      MemGateFreeMb: d(m.MEM_GATE_FREE_MB_RANGE, m.DEFAULT_MEM_GATE_FREE_MB),
      MemGateCompressorPct: d(m.MEM_GATE_COMPRESSOR_PCT_RANGE, m.DEFAULT_MEM_GATE_COMPRESSOR_PCT),
      MemGateSwapGrowthMb: d(m.MEM_GATE_SWAP_GROWTH_MB_RANGE, m.DEFAULT_MEM_GATE_SWAP_GROWTH_MB),
      MemGateSwapGrowthMin: d(m.MEM_GATE_SWAP_GROWTH_MIN_RANGE, m.DEFAULT_MEM_GATE_SWAP_GROWTH_MIN),
    },
    roots: typeof raw === "string" ? { [raw]: rootSetting.normalizeWorktreeRoot(raw) } : {},
  };
}

describe("app settings", () => {
  test("read: every column, a missing row and a missing table", async () => {
    for (const row of SETTING_ROWS) {
      setRow(db, row);
      await same("app_settings.read", [dbPath], () => app.readAppSettings());
    }
    // Every column filled, so none is swapped with its neighbour.
    const columns = db.query("select name, type from pragma_table_info('app_settings')").all() as Array<{ name: string; type: string }>;
    setRow(db, Object.fromEntries(columns.filter((c) => c.name !== "id").map((c, i) => [c.name, /INT|REAL/i.test(c.type) ? i % 3 : `v-${c.name}`])));
    await same("app_settings.read", [dbPath], () => app.readAppSettings());
    db.run("delete from app_settings");
    await same("app_settings.read", [dbPath], () => app.readAppSettings());
    const empty = join(ROOT, "empty.sqlite");
    new Database(empty).close();
    expect("error" in (await rust("app_settings.read", empty))).toBe(true);
    expect(await ok("app_settings.get", empty)).toEqual(await ok("app_settings.read", dbPath));
    db.run("insert into app_settings (id) values (1)");
  });

  test("update: the same patch leaves the same row, errors included", async () => {
    const patches: Array<Record<string, unknown>> = [
      {},
      { notASetting: 1 },
      { aiProvider: "x", claudeMaxTokens: 4096, claudeCodeEnabled: true, keepAwakeEnabled: false, dockCount: 2 },
      { claudeCodeEnabled: "", discordPresenceEnabled: "false", calendarEnabled: 0, sessionDefaultFast: [] },
      { claudeModel: 5, claudeEffort: 5.5, openaiModel: true, worktreeMaxPerProject: 2.5, commandMaxMinutes: "12" },
      { aiProvider: null, claudeMaxTokens: null, claudeCodeEnabled: null },
      { aiProvider: "kept?", claudeModel: ["a"] },
    ];
    const other = join(ROOT, "copy.sqlite");
    db.run(`vacuum into '${other}'`);
    for (const patch of patches) {
      const bun = bunSide(() => app.updateAppSettings(patch as any));
      const got = await rust("app_settings.update", other, patch);
      if ("error" in bun) expect(got).toEqual(bun);
      else expect(got).toEqual(bun);
      const dump = (d: Database) => d.query("select * from app_settings").all().map((r: any) => ({ ...r, updated_at: typeof r.updated_at }));
      const copy = new Database(other);
      expect(dump(copy)).toEqual(dump(db));
      copy.close();
    }
  });

  test("resolvers: setting ?? env ?? default", async () => {
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    for (const row of SETTING_ROWS) {
      setRow(db, row);
      const s = app.readAppSettings();
      for (const env of SETTING_ENVS) {
        const clear = Object.fromEntries(RESOLVER_ENV.map((k) => [k, env[k]]));
        const bun = withEnv(clear, () => ({
          aiProvider: app.resolveAiProvider(s), claudeModel: app.resolveClaudeModel(s), claudeCodeModel: app.resolveClaudeCodeModel(s),
          claudeMaxTokens: app.resolveClaudeMaxTokens(s), openaiModel: app.resolveOpenaiModel(s), openaiMaxTokens: app.resolveOpenaiMaxTokens(s),
          codexModel: app.resolveCodexModel(s), museModel: app.resolveMuseModel(s), permissionMode: app.resolveClaudeCodePermissionMode(s),
          museApproval: app.resolveMuseApprovalMode(), codexApproval: app.resolveCodexApprovalMode(s), claudeCodeEnabled: app.resolveClaudeCodeEnabled(s),
          claudeEffort: app.settingClaudeEffort(s), codexEffort: app.settingCodexReasoningEffort(s), outputLanguage: app.resolveOutputLanguage(s),
          discordEnabled: app.resolveDiscordPresenceEnabled(s), discordDetail: app.resolveDiscordDetailLevel(s), agentRuntime: app.resolveAgentRuntime(s),
          checkpoints: app.resolveTurnCheckpointsEnabled(s), keepAwake: app.resolveKeepAwakeEnabled(s), preJob: app.resolvePreJobAwakeMinutes(s),
          scheduleWake: app.resolveScheduleWakeEnabled(s), taskSubagentModel: app.resolveTaskSubagentModel(s), worktreeRoot: app.resolveWorktreeRootSetting(s),
          maxPerProject: app.resolveWorktreeMaxPerProject(s), diskFloor: app.resolveWorktreeDiskFloorGb(s), memGate: app.resolveMacMemoryGateThresholds(s),
          cargo: app.resolveCargoTargetMode(s), gcForeign: app.resolveGcForeign(s), commandMax: app.resolveCommandMaxMinutes(s),
          quarantine: app.resolveWorktreeQuarantineDays(s), abandon: app.resolveWorktreeAbandonDays(s), hooks: app.resolveClaudeWorktreeHooks(s),
        }));
        const got = await ok("app_settings.resolve", s, env, rules(s));
        const { owners, classes, warned, ...rest } = got;
        expect(rest).toEqual(JSON.parse(JSON.stringify(bun, (_k, v) => (v === undefined ? null : v))));
        expect([owners, classes]).toEqual([app.resolveOwnerNames(s), app.resolveReservedAskClasses(s)]);
        expect(warned).toEqual(!s.claudeModel && env.CLAUDE_CODE_MODEL ? ["CLAUDE_CODE_MODEL>CLAUDE_MODEL"] : []);
      }
    }
    warnings.mockRestore();
    setRow(db, {});
  });
});

describe("small helpers", () => {
  test("boot timer, child env, quiet mode", async () => {
    for (const raw of [undefined, "", "  ", "0", "5", " 7 ", "1.5", "-3", "1e3", "99999999999999999999", "x"]) {
      const env: Record<string, string> = raw === undefined ? {} : { TOPICS_TEST_BOOT_TIMER_MS: raw };
      await same("small.boot_timer_delay", [1000, env], () => boot.bootTimerDelay(1000, env));
    }
    const env = { GATEWAY_TOKEN: "g", TOPICS_SECRET_AGE_IDENTITY: "i", PATH: "/bin", GATEWAY_TOKEN_2: "k" };
    await same("small.without_gateway_token", [env], () => childEnv.withoutGatewayToken(env));
    for (const value of [undefined, "1", " TRUE ", "yes", "on", "0"]) {
      const e: Record<string, string> = value === undefined ? {} : { TOPICS_QUIET: value };
      await same("small.is_quiet", [e], () => quiet.isQuietMode(e));
    }
    const log = spyOn(console, "log").mockImplementation(() => {});
    for (const [on, keep] of [["1", undefined], ["1", "ci, Usage"], ["1", " , "], ["0", "ci"]] as const) {
      const e: Record<string, string> = { TOPICS_QUIET: on, ...(keep === undefined ? {} : { TOPICS_QUIET_KEEP: keep }) };
      for (const what of ["CI status", "usage sampling", "dispatcher"]) {
        await same("small.quiet_skip", [what, e], () => withEnv({ TOPICS_QUIET_KEEP: keep, TOPICS_QUIET: on }, () => quiet.quietSkip(what)));
      }
    }
    log.mockRestore();
    for (const q of [true, false]) for (const l of [true, false]) for (const p of [true, false]) {
      await same("small.resume_refusal", [q, l, p], () => quiet.resumeRefusal({ quiet: q, leaseConfigured: l, isPrimary: () => p }));
    }
  });

  test("warn throttling: windows and the sweep", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const out = spyOn(console, "warn").mockImplementation(() => {});
    const steps: Array<[string, number]> = [["a", 0], ["a", 59_999], ["b", 0], ["a", 1], ["a", 0]];
    for (let i = 0; i < 300; i++) steps.push([`k${i}`, 0]);
    steps.push(["late", 60_000], ["a", 0]);
    for (const [key, later] of steps) {
      now += later;
      const before = out.mock.calls.length;
      warn.warnThrottled(key);
      expect(await ok("small.warn_due", key, now)).toEqual([out.mock.calls.length > before, warn.warnThrottledSize()]);
    }
    clock.mockRestore();
    out.mockRestore();
  });

  test("busy errors and the deferred write", async () => {
    for (const [code, text] of [["SQLITE_BUSY", "x"], ["SQLITE_BUSY_SNAPSHOT", ""], ["", "Error: database is LOCKED"], ["SQLITE_LOCKED", ""], ["SQLITE_ERROR", "no"], ["", ""]]) {
      await same("small.busy", [code, text], () => busy.isSqliteBusy({ code, toString: () => text }));
    }
    await same("small.busy_delays", [], () => busy.BUSY_RETRY_DELAYS_MS);
    for (const [failures, text] of [[0, "database is locked"], [1, "database is locked"], [9, "database is locked"], [1, "other"]] as const) {
      const messages: string[] = [];
      let left = failures;
      const run = () => busy.writeWhenFree("label", () => {
        if (--left >= 0) throw new Error(text);
        return 7;
      }, { delaysMs: [1, 1], warn: (m) => messages.push(m) });
      let value: number | undefined, error: string | undefined;
      try { value = run(); } catch (e) { error = (e as Error).message; }
      await Bun.sleep(60);
      const got = await rust("small.write_when_free", failures, text);
      expect(got).toEqual(error !== undefined ? { error } : { ok: { value: value ?? null, warnings: messages } });
    }
  });

  test("claude bin spec and the client path guard", async () => {
    const spec = await ok("small.claude_bin_spec", "/u", "/n");
    const source = readFileSync(join(REPO, "server/lib/claude-bin.ts"), "utf-8");
    // Every candidate of the TypeScript list, in order.
    const posix = [...source.slice(source.indexOf("posixPaths")).matchAll(/^\s+(?:join\(HOME, "([^"]+)"\)|"(\/[^"]+)")/gm)].map((m) => (m[1] ? join("/u", m[1]) : m[2]));
    expect(spec.posixPaths).toEqual(posix);
    expect(spec.windowsDirs).toEqual([join("/u", ".local/bin"), join("/u", ".bun/bin"), "/n", join("/u", "AppData/Local/Microsoft/WinGet/Links")]);
    expect([spec.agentId, spec.binary, spec.envVar]).toEqual(["claude-code", "claude", "CLAUDE_BIN"]);
    expect(await ok("small.resolve_claude_bin")).toBe("/fake/home/.local/bin/claude");
    const agentHome = join(ROOT, "agent-home");
    const token = "cd34".repeat(16);
    mkdirSync(agentHome, { recursive: true });
    writeFileSync(join(agentHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token, startedAt: "x" }));
    for (const device of [true, false]) for (const agent of [true, false]) for (const path of ["/p", "/q"]) {
      const headers = { "x-daemon-token": agent ? token : "0".repeat(64) };
      expect(await ok("small.client_path_refused", device, headers, agentHome, "/p", path)).toBe(device && !agent && path !== "/p");
    }
    expect(await ok("small.client_path_error")).toBe("path must be inside a known project");
  });
});

describe("agent profiles and workspace", () => {
  test("front matter, profiles of both roots, summaries and the description", async () => {
    const home = dir("ap", "home"), cwd = dir("ap", "cwd");
    const texts = [
      "---\nname: reviewer\ndescription: Reviews code. Then more.\nmodel: opus\neffort: high\ntools: [Read, 'Grep', \"Bash\" , ]\n---\nBody here\n",
      "---\r\nname:  'Quoted'  \r\ndescription: \"a \\\"b\\\"\"\r\n---\r\n  instructions  ",
      "---\nmodel:\ndescription:\ntools:\n---",
      "no frontmatter", "---\nx: 1\n", "---\n---\nbody", "---\n\n---", "---\n a: 1\n1b: 2\nc-d_e : 3\nk:: v\nk2:'x\"\n---\n",
      "\uFEFF---\nname: bom\n---\n", "---\nname: u\u2028v\n---\n", "---\nname: a\nname: b\n---\n",
    ];
    texts.forEach((text, i) => file(join(home, ".claude", "agents", `p${i}.md`), text));
    file(join(home, ".claude", "agents", "notes.txt"), "---\nname: no\n---");
    file(join(cwd, ".claude", "agents", "zz.md"), "---\nname: reviewer\ndescription: project wins\n---\n");
    file(join(cwd, ".claude", "agents", "Éte.md"), "---\ndescription: " + "x".repeat(200) + "\n---\n");
    for (const text of texts) {
      await same("agent_profiles.parse", [text], () => profiles.parseFrontMatter(text));
    }
    for (const c of [cwd, null, ""]) {
      await same("agent_profiles.read", [home, c], () => [...profiles.readAgentProfiles({ home, cwd: c }).values()]);
    }
    await same("agent_profiles.read", [join(ROOT, "nobody"), null], () => []);
    for (let i = 0; i < texts.length; i++) {
      const path = join(home, ".claude", "agents", `p${i}.md`);
      await same("agent_profiles.instructions", [path], () => profiles.profileInstructions({ path }));
    }
    await same("agent_profiles.instructions", ["/no/file"], () => profiles.profileInstructions({ path: "/no/file" }));
    for (const d of ["", "  One.  Two.", "No stop at all", "v1.2 is out. Next", ". leading", "a! b", "😀".repeat(100), "word ".repeat(60), "x\n\ny? z"]) {
      // A cut inside a surrogate pair is U+FFFD here, as it becomes on any wire Bun writes it to.
      await same("agent_profiles.summary", [d], () => profiles.profileSummary(d).toWellFormed());
    }
    const all = profiles.readAgentProfiles({ home, cwd });
    await same("agent_profiles.describe", [[...all.values()]], () => profiles.agentTypeDescription(all));
    await same("agent_profiles.describe", [[]], () => profiles.agentTypeDescription(new Map()));
  });

  test("the folder a session works in", async () => {
    const project = dir("ws", "project"), tree = dir("ws", "tree");
    mkdirSync(join(HOME, "in-home"), { recursive: true });
    db.run("PRAGMA foreign_keys = OFF");
    const columns = db.query("select name, type, \"notnull\", dflt_value from pragma_table_info(?)");
    const insert = (table: string, values: Record<string, unknown>) => {
      for (const c of columns.all(table) as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>) {
        if (c.notnull && c.dflt_value === null && !(c.name in values)) values[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-${values.id}`;
      }
      const keys = Object.keys(values);
      db.query(`insert into ${table} (${keys.join(",")}) values (${keys.map(() => "?").join(",")})`).run(...(Object.values(values) as any[]));
    };
    const statuses = (db.query("select sql from sqlite_master where name = 'worktrees'").get() as { sql: string }).sql;
    const notReady = /'(creating|pending|removed|failed|archived)'/.exec(statuses)?.[1] ?? "creating";
    insert("worktrees", { id: "w1", mode: "branch", abs_path: tree, status: "ready" });
    insert("worktrees", { id: "w2", mode: "branch", abs_path: tree + "-b", status: "ready" });
    insert("worktrees", { id: "w3", mode: "branch", abs_path: dir("ws", "other"), status: notReady });
    const topics: Array<[string, string | null, string | null]> = [
      ["wt", project, "w1"], ["gone", project, "w2"], ["busy", project, "w3"], ["plain", project, null], ["tilde", "~/in-home", null],
      ["tildex", "~nope", null], ["none", null, null], ["missing", "/no/such", null],
    ];
    for (const [key, path, worktree] of topics) insert("topics", { id: `t-${key}`, session_key: key, project_path: path, worktree_id: worktree });
    for (const key of [...topics.map((t) => t[0]), "unknown"]) {
      await same("agent_workspace.topic", [dbPath, key, { HOME }], () => workspace.getTopicWorkspaceForSession(key));
      for (const configured of [undefined, "", "/configured"]) {
        await same("agent_workspace.session", [dbPath, key, { HOME }, configured ?? null], () =>
          withEnv({ CLAUDE_CODE_WORKSPACE: undefined }, () => workspace.agentWorkspaceForSession(key, configured)));
      }
    }
    db.run("PRAGMA foreign_keys = ON");
  });
});

describe("resend counts", () => {
  test("the chain, the count and the walk up parent_id", async () => {
    const path = join(ROOT, "resend.sqlite");
    const a = new Database(path);
    const schema = (d: Database) => {
      d.run("create table messages (id text primary key, session_key text, role text, blocks text, parent_id text, end_reason text, latency_ms integer)");
      d.run((db.query("select sql from sqlite_master where name = 'resend_counts'").get() as { sql: string }).sql);
      const m = d.query("insert into messages values (?,?,?,?,?,?,?)");
      const ripreso = (n?: number) => JSON.stringify([{ kind: "ripreso", ...(n === undefined ? {} : { attempt: n }) }, null, { kind: "text" }]);
      m.run("u1", "s", "user", null, null, null, null);
      m.run("a1", "s", "assistant", ripreso(2), "u1", null, null);
      m.run("u2", "s", "user", null, "a1", null, null);
      m.run("a2", "s", "assistant", ripreso(), "u2", null, null);
      m.run("a3", "s", "assistant", "[]", "a2", null, null);
      m.run("u3", "s", "user", null, "a3", null, null);
      m.run("a4", "s", "assistant", "not json", "u3", "done", 12);
      m.run("loop", "s", "user", null, "loop", null, null);
      m.run("x1", "s", "assistant", '{"kind":"ripreso"}', null, "done", null);
    };
    schema(a);
    const other = join(ROOT, "resend-rust.sqlite");
    const b = new Database(other);
    schema(b);
    for (const last of ["u1", "a1", "u2", "a2", "a3", "u3", "a4", "x1", "loop", "nothing"]) {
      await same("resend_count.in_chain", [path, "s", last], () => resends.attemptsInChain(a, "s", last));
    }
    const both = async (fn: "record" | "note_copy", bun: () => void, ...args: unknown[]) => {
      bun();
      await ok(`resend_count.${fn}`, other, "s", ...args);
      const dump = (d: Database) => d.query("select message_id, session_key, attempts, typeof(attempts) t, free_probes, last_copy_id from resend_counts order by 1").all();
      expect(dump(b)).toEqual(dump(a));
    };
    const check = async () => {
      await same("resend_count.has_counts", [path, "s"], () => resends.chatHasCounts(a, "s"));
      for (const id of ["u1", "u2", "u3", "c1", "zz"]) await same("resend_count.chain_of", [path, "s", id], () => resends.resendChainOf(a, "s", id));
    };
    await check();
    const chain = { messageId: "u1", attempts: 1, freeProbes: 0 };
    await both("record", () => resends.recordResend(a, "s", chain), chain);
    await check();
    await both("note_copy", () => resends.noteResendCopy(a, "s", "u1", "u3"), "u1", "u3");
    await check(); // u3 was answered by a4
    const next = { messageId: "u1", attempts: 3, freeProbes: 2 };
    await both("record", () => resends.recordResend(a, "s", next), next);
    await check();
    await both("note_copy", () => resends.noteResendCopy(a, "s", "u1", "u2"), "u1", "u2");
    await check();
    for (const blocks of [null, {}, [], [{ kind: "ripreso", attempt: -1 }], [{ kind: "ripreso", attempt: "3" }], [{ kind: "ripreso", attempt: 4 }, { kind: "ripreso" }]]) {
      await same("resend_count.on_row", [blocks], () => resends.attemptsOnRow(blocks as any));
    }
    a.close();
    b.close();
  });
});

describe("instance files", () => {
  test("the closed list and where each entry lives", async () => {
    await same("instance_files.entries", [], () => instance.INSTANCE_ENTRIES);
    await same("instance_files.constants", [], () => [instance.ID_SEGMENT, instance.FILE_SEGMENT]);
    for (const dirs of [{ stateDir: "/s/", secretsDir: "/s/.sec", appDataDir: "/a/../b", dataDir: "/d" }, { stateDir: "/s" }, { stateDir: "" }]) {
      const one = (run: () => string) => bunSide(run);
      await same("instance_files.paths", [dirs], () => instance.INSTANCE_ENTRIES.map((e) => [one(() => instance.instanceBaseDir(e, dirs)), one(() => instance.instanceEntryPath(e, dirs))]));
    }
  });
});

describe("file tail", () => {
  test("appends, split characters, a skip, a truncation, shrink and the end of the file", async () => {
    const a = join(ROOT, "tail-bun.log"), b = join(ROOT, "tail-rust.log");
    const bun = tail.openTail(a);
    const id = await ok("file_tail.open", b, 0);
    const read = async (max?: number) => {
      const r = tail.readTail(bun, max);
      expect(await ok("file_tail.read", id, max ?? null)).toEqual({ ...r, offset: bun.offset });
    };
    const both = (run: (p: string) => void) => { run(a); run(b); };
    await read();
    both((p) => writeFileSync(p, Uint8Array.from([0xef, 0xbb])));
    await read();
    both((p) => appendFileSync(p, Uint8Array.from([0xbf, 0x68, 0x69, 0xe2, 0x82])));
    await read();
    both((p) => appendFileSync(p, Uint8Array.from([0xac, 0x0a, 0xff, 0xc3, 0x28, 0xed, 0xa0, 0x80, 0xf0, 0x9f])));
    await read();
    both((p) => appendFileSync(p, "\nline two €€€\nline three\n"));
    await read(10);
    both((p) => appendFileSync(p, "x".repeat(50) + "\nlast\n"));
    tail.shrinkLog(bun, 1000);
    expect(await ok("file_tail.shrink", id, 1000)).toBe(bun.offset);
    tail.shrinkLog(bun, 30);
    expect(await ok("file_tail.shrink", id, 30)).toBe(bun.offset);
    expect(readFileSync(b)).toEqual(readFileSync(a));
    await read();
    both((p) => writeFileSync(p, "new\n"));
    await read();
    tail.shrinkLog(bun, 0);
    await ok("file_tail.shrink", id, 0);
    expect(readFileSync(b)).toEqual(readFileSync(a));
    for (const text of ["", "one\ntwo\nthree\n", "a-very-long-single-line", "\uFEFFé€\nz"]) {
      file(a, text);
      for (const max of [0, 3, 6, 9, 1000]) await same("file_tail.end", [a, max], () => tail.readFileEnd(a, max));
    }
    await same("file_tail.end", [join(ROOT, "absent"), 5], () => tail.readFileEnd(join(ROOT, "absent"), 5));
  });
});

describe("low priority", () => {
  test("argv, the toggle, the tree, the browser and the agent workspaces", async () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const nice of [true, false]) for (const taskpolicy of [true, false]) {
        const have = { nice, taskpolicy };
        await same("low_priority.argv", [["bun", "test"], platform, have], () => low.lowPriorityArgv(["bun", "test"], platform, have));
        for (const [pid, on] of [[42, true], [42, false], [0, true], [-1, true]] as const) {
          const ran: unknown[] = [];
          low.setBackground(pid, on, platform, have, (cmd, args) => ran.push([cmd, args]));
          expect(await ok("low_priority.set_background", pid, on, platform, have)).toEqual(ran);
        }
      }
    }
    const children: Record<string, number[]> = { "1": [2, 3], "2": [4, 3], "4": [1] };
    expect(await ok("low_priority.tree", 1, true, children)).toEqual(await low.setBackgroundTree(1, true, { listChildren: async (p) => children[p] ?? [], apply: () => {} }));
    expect(await ok("low_priority.tree", 0, true, children)).toEqual([]);
    const owners = [
      [], [{ contextId: "a" }], [{ contextId: "a", sessionKey: "d" }], [{ contextId: "a", workspace: "/w" }], [{ contextId: "a", sessionKey: "d", watchers: 1 }],
      [{ contextId: "a", sessionKey: "d" }, { contextId: "b", sessionKey: "person" }],
    ];
    for (const o of owners) {
      await same("low_priority.browser", [o, ["d"], ["/w"]], () => low.browserShouldBeBackground(o, { isDispatched: (k) => k === "d", isAgentCwd: (w) => w === "/w" }));
    }
    for (const [cwd, parent] of [["/h/.topics/worktrees/x", null], ["/h/.topics/worktrees", null], ["/h/.topics/worktrees-x", null], ["/r/.claude/worktrees/a", null], ["/r", "p"], ["/r", ""]] as const) {
      await same("low_priority.agent_workspace", [cwd, parent, "/h"], () => low.isAgentWorkspace(cwd, parent ?? undefined, "/h"));
    }
    const child = Bun.spawn(["sh", "-c", "sleep 5 & sleep 5 & wait"]);
    await Bun.sleep(100);
    const found = await ok("low_priority.pgrep", child.pid);
    expect(found.length).toBe(existsSync("/usr/bin/pgrep") ? 2 : 0);
    for (const pid of found) process.kill(pid);
    child.kill();
  });
});

describe("time zones", () => {
  const odd = ["europe/rome", " Europe/Rome ", "US/Pacific", "Asia/Calcutta", "asia/kolkata", "UTC", "utc", "Etc/UTC", "GMT", "Etc/GMT+5", "EST", "EST5EDT",
    "CET", "+01:00", "-0330", "+05", "+1", "+24:00", "Z", "Factory", "posixrules", "localtime", "posix/Europe/Rome", "Etc/Unknown", "SystemV/EST5",
    "IST", "PST", "Mars/X", "", "  ", "Zulu", "Universal", "America/Argentina/Buenos_Aires"];

  test("which names are zones, and their spelling", async () => {
    const names = [...new Set([...Intl.supportedValuesOf("timeZone"), ...odd])];
    expect(await ok("device_time_zone.valid", names)).toEqual(names.map((n) => zones.isValidTimeZone(n)));
    expect(await ok("device_time_zone.normalize", names)).toEqual(names.map((n) => zones.normalizeTimeZone(n)));
  });

  test("wall clock, day, gaps and repeats", async () => {
    const instants = [0, 1_767_225_600_000, 1_774_746_000_000, 1_774_749_600_000, 1_792_890_000_000, 1_792_893_600_000, 1_798_070_399_999, -86_400_001];
    for (let i = 0; i < 80; i++) instants.push(1_735_689_600_000 + i * 13_337_777);
    for (const zone of ["Europe/Rome", "America/New_York", "Australia/Lord_Howe", "Asia/Kathmandu", "America/Santiago", "UTC", "+05:30"]) {
      await same("device_time_zone.instants", [instants, zone], () => instants.map((ms) => [
        zones.zonedParts(ms, zone), zones.clockHM(ms, zone), zones.dayOf(ms, zone), zones.startOfDayMs(ms, 0, zone), zones.startOfDayMs(ms, 3, zone),
        zones.nextWallClockAfter(ms, 600, zone), zones.nextWallClockAfter(ms, 150, zone),
      ]));
      const walls = [
        { year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, { year: 2026, month: 10, day: 25, hour: 2, minute: 30 }, { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        { year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, { year: 2026, month: 1, day: 0 }, { year: 2026, month: 13, day: 1 }, { year: 2026, month: 2, day: 40, hour: 25, minute: 61 },
      ];
      await same("device_time_zone.walls", [walls, zone], () => walls.map((w) => zones.zonedWallToMs(w, zone)));
    }
    expect("error" in (await rust("device_time_zone.instants", [0], "Mars/X"))).toBe(true);
  });

  test("setting, then $TZ, then the system", async () => {
    for (const tz of [undefined, "", "Asia/Tokyo", ":europe/rome", "Mars/X", "  America/Lima  "]) {
      const env: Record<string, string> = tz === undefined ? {} : { TZ: tz };
      await same("device_time_zone.system", [env], () => withEnv({ TZ: tz }, () => zones.systemTimeZone()));
      for (const chosen of [null, "", "Europe/Paris", " europe/paris ", "Nowhere"]) {
        db.run("update app_settings set time_zone = ? where id = 1", [chosen]);
        await same("device_time_zone.device", [{ timeZone: chosen }, env], () => withEnv({ TZ: tz }, () => zones.deviceTimeZone()));
      }
    }
    db.run("update app_settings set time_zone = null where id = 1");
  });
});

describe("image shape", () => {
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const text = (s: string) => [...Buffer.from(s)];
  const png = (w: number, h: number) => [0x89, ...text("PNG\r\n\x1a\n"), ...u32(13), ...text("IHDR"), ...u32(w), ...u32(h)];
  const gif = (w: number, h: number, v = "GIF89a") => [...text(v), w & 255, w >> 8, h & 255, h >> 8];
  const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
  const sof = (w: number, h: number) => seg(0xc0, [8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0]);
  const webp = (chunk: string, rest: number[]) => [...text("RIFF"), 0, 0, 0, 0, ...text("WEBP" + chunk), ...rest];

  test("headers of every format, and doubt", async () => {
    const cases: number[][] = [
      png(1280, 720), png(0, 10), png(10, 0), png(5, 5).slice(0, 20), gif(3, 300), gif(3, 300, "GIF87a"), gif(1, 1).slice(0, 8), gif(0, 4),
      [0xff, 0xd8, ...seg(0xe0, [1, 2, 3]), ...seg(0xc4, [0, 0, 0, 0, 0, 0]), ...sof(640, 480)],
      [0xff, 0xd8, 0xff, 0xff, 0x00, 0xff, 0xd0, ...sof(7, 9)], [0xff, 0xd8, ...seg(0xda, [0]), ...sof(1, 1)], [0xff, 0xd8, 0xff, 0xe0, 0, 1, 0, 0, 0, 0, 0, 0],
      webp("VP8X", [10, 0, 0, 0, 0, 0, 0, 0, 0x0f, 0x27, 0, 0x57, 0x01, 0]),
      webp("VP8 ", [0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x42, 0xe0, 0x01]),
      webp("VP8 ", [0, 0, 0, 0, 0, 0, 0, 0, 0x01, 0x2a, 1, 0, 1, 0]),
      webp("VP8L", [0, 0, 0, 0, 0x2f, 0x7f, 0xc2, 0x3b, 0x00, 0, 0, 0, 0, 0]),
      webp("ALPH", Array(14).fill(0)),
      ...['<svg width="240" height="80">', "<SVG WIDTH='10px' height=' 20.5 '>", '<?xml?><svg viewBox="0 0 300 100"/>', '<svg width="100%" height="50" viewbox="-1,-1, 30 , 60">',
        '<svg width="1.2.3" height="4">', '<svg width="0" height="4" viewBox="0 0 0 5">', '<svgx width="1" height="1">', '<svg stroke-width="3" height="4">', "<svg>", "plain text",
        '<svg\u00a0width="4"\u00a0height="5">', '<svg wıdth="4" height="5">'].map(text),
      [],
    ];
    for (const [i, bytes] of cases.entries()) {
      await same("image_shape.buffer", [bytes], () => images.imageShapeFromBuffer(Buffer.from(bytes)));
      const path = file(join(ROOT, "img", `${i}.png`), Uint8Array.from(bytes));
      await same("image_shape.shape", [path], () => images.imageShape(path));
    }
    await same("image_shape.shape", [join(ROOT, "img", "absent")], () => images.imageShape(join(ROOT, "img", "absent")));
  });

  test("a JPEG whose size is past the window", async () => {
    const big = Array(60_000).fill(0);
    const path = file(join(ROOT, "img", "big.jpg"), Uint8Array.from([0xff, 0xd8, ...seg(0xe1, big), ...seg(0xe1, big), ...sof(11, 22)]));
    await same("image_shape.shape", [path], () => images.imageShape(path));
    expect((await ok("image_shape.shape", path)).width).toBe(11);
  });

  test("blank-like", async () => {
    for (const [bytes, width, height, vector] of [[4257, 1280, 720, false], [21000, 1280, 720, false], [174, 240, 80, true], [174, 240, 80, false], [0, 10, 10, false], [10, 0, 10, false]] as const) {
      await same("image_shape.blank", [bytes, width, height, vector], () => images.isBlankLikeImage({ bytes, width, height, vector }));
    }
  });
});

describe("path env", () => {
  test("ansi, pty wrapping, PATH assembly, login shell", async () => {
    for (const s of ["plain", "\x1b[31mred\x1b[0m", "\x1b]0;title\x07after", "\x9b1;2Hx", "^D\b\bhello", "^D alone ^\b", "^^C\b", "a\r\nb\rc\td\x00\x7f\x0b", "\x1b[?25l\x1b(B\x1b=\x1b>", "\x1b[38;5;196mé€\x1b[m", "\x1b[١m", "\x1b"]) {
      await same("path_env.strip_ansi", [s], () => pathEnv.stripAnsi(s));
    }
    for (const argv of [[], ["gh", "auth", "login"], ["a b", "it's", "$x"]]) {
      await same("path_env.wrap_pty", [argv, process.platform], () => pathEnv.wrapPty(argv));
    }
    await same("path_env.real_home", [], () => pathEnv.realHome());
    await same("path_env.extra", [process.platform, pathEnv.realHome()], () => pathEnv.EXTRA_PATHS);
    const current = "/usr/bin:/x::/y:/x";
    const login = pathEnv.loginShellPath();
    await same("path_env.join", [process.platform, pathEnv.EXTRA_PATHS, login, current], () => pathEnv.augmentPath(current));
    const shell = file(join(ROOT, "shell.sh"), '#!/bin/sh\necho noise; printf "__TP__ /from/shell:/bin \\n__TP__"\n');
    chmodSync(shell, 0o755);
    expect(await ok("path_env.login", { SHELL: shell })).toBe("/from/shell:/bin");
    expect(await ok("path_env.login", { SHELL: "/no/shell" })).toBe("");
    const failing = file(join(ROOT, "failing.sh"), '#!/bin/sh\nprintf "__TP__/a__TP__"; exit 1\n');
    chmodSync(failing, 0o755);
    expect(await ok("path_env.login", { SHELL: failing })).toBe("");
    // The driver asks its own login shell: only the shape is compared.
    const merged = await ok("path_env.augment_env", { A: "1", PATH: "/base" }, { B: "2", A: "3" });
    expect([merged.A, merged.B]).toEqual(["3", "2"]);
    expect(merged.PATH.split(":").slice(0, pathEnv.EXTRA_PATHS.length)).toEqual(pathEnv.EXTRA_PATHS);
    expect(merged.PATH.split(":")).toContain("/base");
  });
});

describe("native parity", () => {
  const home = join(ROOT, "np");

  test("the user's rules: hub, fallback with imports, too big, none", async () => {
    const check = () => same("native_parity.rules", [home], () => native.readUserRulesSource(home));
    mkdirSync(home, { recursive: true });
    await check();
    file(join(home, "shared", "TOOLS.md"), "tool rules");
    file(join(home, ".claude", "local.md"), "local rules");
    file(join(home, ".claude", "CLAUDE.md"), "top\r\n@~/shared/TOOLS.md\r\n@local.md\n@missing.md\n not@this\n@two words\n@../shared/TOOLS.md");
    await check();
    file(join(home, ".agents", "AGENTS.md"), "   \n");
    await check();
    file(join(home, ".agents", "AGENTS.md"), "the hub");
    await check();
    file(join(home, ".agents", "AGENTS.md"), "x".repeat(64 * 1024 + 1));
    await check();
  });

  test("memory folder and index, the working folder and recall", async () => {
    const repo = dir("np", "repo.dot"), sub = dir("np", "repo.dot", "a", "b"), plain = dir("np", "plain");
    spawnSync("git", ["init", "-q", repo], { env: gitEnv() });
    spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "c"], { env: gitEnv() });
    const linked = join(home, "linked-worktree");
    spawnSync("git", ["-C", repo, "worktree", "add", "-q", linked], { env: gitEnv() });
    expect(existsSync(linked)).toBe(true);
    for (const cwd of [repo, sub, linked, plain, "/no/such.dir"]) await same("native_parity.memory_dir", [cwd, home], () => native.claudeMemoryDir(cwd, home));
    const memory = native.claudeMemoryDir(sub, home);
    for (const body of ["  \n", Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n"), "é".repeat(30_000), "😀".repeat(13_000)]) {
      file(join(memory, "MEMORY.md"), body);
      await same("native_parity.memory_index", [sub, home, {}], () => native.readClaudeMemoryIndex(sub, home));
    }
    for (const value of ["1", "TRUE", "no"]) {
      const env = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: value };
      await same("native_parity.memory_index", [sub, home, env], () => withEnv(env, () => native.readClaudeMemoryIndex(sub, home)));
    }
    for (const [topic, env] of [["/t", {}], [null, { TOPICS_WORKSPACE: "/ws" }], ["", { TOPICS_WORKSPACE: "" }]] as const) {
      await same("native_parity.working_dir", [topic, env, homedir()], () => withEnv({ TOPICS_WORKSPACE: (env as any).TOPICS_WORKSPACE }, () => native.nativeWorkingDir(topic)));
    }
    const bin = file(join(home, "bin", "memrecall"), '#!/bin/sh\nread x\nprintf \'{"hookSpecificOutput":{"additionalContext":"from %s"}}\' "$1"\n');
    chmodSync(bin, 0o755);
    const bun = await native.recallMemoryContext("p", plain, home);
    const answer = '{"hookSpecificOutput":{"additionalContext":"from --hook"}}';
    expect(await ok("native_parity.recall", "p", plain, home, { PATH: "" }, 0, answer)).toBe(bun);
    expect(await ok("native_parity.recall", "p", plain, home, {}, 0, '{"hookSpecificOutput":{"additionalContext":"$ARGV | $STDIN"}}'))
      .toBe(`${bin} --hook | ${JSON.stringify({ prompt: "p", cwd: plain }).replaceAll('"', "'")}`);
    for (const [code, out] of [[1, answer], [null, answer], [0, "  "], [0, "nope"], [0, '{"hookSpecificOutput":{"additionalContext":"  "}}']] as const) {
      expect(await ok("native_parity.recall", "p", plain, home, {}, code, out)).toBe(null);
    }
  });

  test("skills: frontmatter forms, symlinks, switched off, order and the block", async () => {
    const own = dir("np", "skills-home");
    const hub = join(own, ".agents", "skills");
    const skill = (name: string, text: string) => file(join(hub, name, "SKILL.md"), text);
    skill("beta", "---\ndescription: |\n  first line\n\n  second paragraph\nname: x\n---\nbody description: not this");
    skill("Alpha", '---\ndescription: "quoted"\n---\n');
    skill("alpha2", "---\ndescription: >-\n\n  folded\n  more\n---\n");
    skill("long", `---\ndescription: ${"y".repeat(400)}\n---\n`);
    skill("none", "no frontmatter");
    skill("off", "---\ndescription: hidden\n---\n");
    skill("émile", "x: 1\r\ndescription: crlf\r\n");
    dir("np", "skills-home", ".agents", "skills", "no-file");
    symlinkSync(join(hub, "beta"), join(hub, "linked"));
    file(join(own, ".claude", "settings.json"), JSON.stringify({ skillOverrides: { off: "off" } }));
    expect([...slash.disabledSkillNames(own, own)]).toContain("off");
    await same("native_parity.skills", [own, own], () => native.listSkills(own, own));
    await same("native_parity.skills_block", [own], () => native.skillsBlock(own));
    const bare = dir("np", "bare");
    await same("native_parity.skills_block", [bare], () => native.skillsBlock(bare));
    for (const head of ["description:", "description:   \nnext: 1", "x description: no\ndescription: yes", "description: 'a\"", "description: |\nnot indented", "description:|-\n a\n b\n\n c"]) {
      await same("native_parity.description", [head], () => native.descriptionFromFrontMatter(head));
    }
  });

  test("thinking and output caps", async () => {
    const models = ["claude-sonnet-5", "claude-sonnet-5[1m]", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-4-20250514",
      "claude-sonnet-4-0", "claude-sonnet-4", "claude-opus-4", "claude-opus-4-1-20250805", "claude-opus-4-0", "claude-3-7-sonnet-latest", "claude-3-5-haiku-20241022",
      "claude-fable-5", "gpt-5", " Claude-Opus-4 [x] ", "opus-4-55", "sonnet-4[a][b]", "a]b[c]", ""];
    await same("native_parity.max_output", [models], () => models.map(native.modelMaxOutputTokens));
    for (const model of models) {
      for (const effort of [null, "low", "medium", " HIGH ", "xhigh", "max", "huge", ""]) {
        await same("native_parity.thinking", [model, effort, thinking.thinkingGenerationOf(model)], () => native.thinkingConfigFor(model, effort));
        await same("native_parity.budget", [effort], () => native.thinkingBudgetFor(effort));
      }
    }
    for (const n of [null, -1, 0, 1, 1023.9, 5000.7, 1e9]) await same("native_parity.clamp", [n], () => native.clampMaxTokens(n));
  });
});

describe("daemon state", () => {
  const DEAD = 999_999;
  const body = (pid: number, at = new Date().toISOString()) => JSON.stringify({ pid, acquiredAt: at });
  const bunHome = () => process.env.TOPICS_HOME!;
  /** The same lock text in both homes, then the two acquisitions. */
  async function acquire(raw: string | null) {
    const a = bunHome(), b = dir("daemon", "rust");
    for (const home of [a, b]) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
      if (raw !== null) writeFileSync(join(home, "daemon-process.lock"), raw);
    }
    const log = spyOn(console, "log").mockImplementation(() => {});
    let bun: { pid?: number; error?: string };
    try { bun = { pid: daemon.acquireLock().pid }; } catch (e) { bun = { error: (e as Error).message }; }
    log.mockRestore();
    const got = await rust("daemon_state.acquire", b);
    const lock = (home: string) => { try { return readFileSync(join(home, "daemon-process.lock"), "utf-8"); } catch { return null; } };
    return { a, b, bun, got, lock };
  }

  test("no lock, a live holder, a dead one, a pre-boot one, garbage", async () => {
    const competitor = Bun.spawn(["sleep", "30"]);
    for (const raw of [null, body(DEAD), body(competitor.pid), body(competitor.pid, "2000-01-01T00:00:00.000Z"), body(competitor.pid, "not a date"),
      body(0), body(1.5), "", "{", '{"pid":"1"}', body(1)]) {
      const { a, b, bun, got, lock } = await acquire(raw);
      if (bun.error !== undefined) {
        expect([raw, got]).toEqual([raw, { error: bun.error }]);
        expect(lock(b)).toBe(lock(a));
      } else {
        const driverPid = (got as any).ok.pid;
        expect(JSON.parse(lock(b)!).pid).toBe(driverPid);
        expect(Object.keys(JSON.parse(lock(b)!))).toEqual(Object.keys(JSON.parse(lock(a)!)));
        expect(statSync(join(b, "daemon-process.lock")).mode).toBe(statSync(join(a, "daemon-process.lock")).mode);
        // Our own lock is taken again.
        expect((await ok("daemon_state.acquire", b)).pid).toBe(driverPid);
      }
      expect(readdirSync(b).sort()).toEqual(readdirSync(a).sort());
    }
    competitor.kill();
  });

  test("a competitor that takes the stale lock while we judge it wins; no hard links", async () => {
    const competitor = Bun.spawn(["sleep", "30"]);
    const home = dir("daemon", "race");
    writeFileSync(join(home, "daemon-process.lock"), body(DEAD));
    const lost = await rust("daemon_state.acquire_seams", home, "race", competitor.pid);
    expect(lost).toEqual({ error: `Another Topics server is already running (pid ${competitor.pid}).` });
    expect(JSON.parse(readFileSync(join(home, "daemon-process.lock"), "utf-8")).pid).toBe(competitor.pid);
    const bare = dir("daemon", "nolinks");
    const taken = await ok("daemon_state.acquire_seams", bare, "no-links", 0);
    expect(JSON.parse(readFileSync(join(bare, "daemon-process.lock"), "utf-8")).pid).toBe(taken.pid);
    writeFileSync(join(bare, "daemon-process.lock"), body(DEAD));
    await ok("daemon_state.acquire_seams", bare, "no-links", 0);
    expect(readdirSync(bare).sort()).toEqual(["daemon-process.lock", "logs"]);
    competitor.kill();
  });

  test("state file, release, uptime", async () => {
    const a = bunHome(), b = dir("daemon", "state");
    const bun = daemon.writeState(4321);
    const got = await ok("daemon_state.write_state", b, 4321);
    expect(Object.keys(got)).toEqual(Object.keys(bun));
    expect(got.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(b, "daemon-state.json")).mode).toBe(statSync(join(a, "daemon-state.json")).mode);
    expect(await ok("daemon_state.read_state", b)).toEqual(JSON.parse(readFileSync(join(b, "daemon-state.json"), "utf-8")));
    // Each reads what the other wrote.
    expect(await ok("daemon_state.read_state", a)).toEqual(bun);
    const good = { pid: 1, port: 2, token: "t".repeat(64), startedAt: "s" };
    for (const state of [good, { ...good, token: "t" }, { ...good, pid: "1" }, { ...good, port: null }, { ...good, startedAt: 3 }, null, []]) {
      writeFileSync(join(a, "daemon-state.json"), JSON.stringify(state));
      await same("daemon_state.read_state", [a], () => daemon.readState());
    }
    await ok("daemon_state.release", b);
    await ok("daemon_state.release", b);
    expect(existsSync(join(b, "daemon-state.json"))).toBe(false);
    await same("daemon_state.state_file", [a], () => daemon.daemonStateFile());
    const times = ["2026-01-01T00:00:00.000Z", "2026-01-01T02:00:00+02:00", "2026-01-01", "2026-01-01T10:00:00", "junk", ""];
    expect(await ok("daemon_state.date_parse", times)).toEqual(JSON.parse(JSON.stringify(times.map((t) => Date.parse(t)))));
    expect(await ok("daemon_state.uptime_since", "junk")).toBe(null);
    expect(await ok("daemon_state.uptime_since", "2999-01-01T00:00:00Z")).toBe(0);
  });

  test("worktree isolation", async () => {
    for (const base of ["/h/.topics/worktrees/p/x", "/h/.topics/worktrees", "/h/.topics/worktrees/", "/h/repo", "/h/.topics/worktrees-x"]) {
      for (const owned of [false, true]) await same("daemon_state.isolation_home", [base, "/h", owned], () => daemon.worktreeIsolationHome(base, "/h", owned));
    }
    for (const env of [{}, { TOPICS_HOME: "/x", PORT: "1", TOPICS_TUNNEL_PORT: "2" }, { BUN_PORT: "3" }, { TOPICS_HOME: "", PORT: "", TOPICS_TUNNEL_PORT: "" }]) {
      await same("daemon_state.isolation_env", [env, "/iso"], () => daemon.worktreeIsolationEnv(env, "/iso"));
    }
  });

  test("binding the port", async () => {
    for (const [code, message] of [["EADDRINUSE", ""], [null, "Failed to start server. Is port 3333 in use?"], [null, "address already in use"], [null, "is port 3333 inuse"], [null, "is port in use"], [null, "bad certificate"]] as const) {
      const err = Object.assign(new Error(message), code ? { code } : {});
      await same("daemon_state.address_in_use", [code, message], () => daemon.isAddressInUse(err));
    }
    const verdicts = [{ stato: "nostro" }, { stato: "silenzio" }, { stato: "ignoto", perche: "why" }, { stato: "estraneo", pid: 3, comando: null }] as const;
    for (const verdict of verdicts) {
      await same("daemon_state.port_message", [3333, verdict], () => daemon.portTakenMessage(3333, verdict));
      for (const [configured, taken] of [[3333, [3333]], [3333, []], [0, []], [3333, [3333, 0]]] as const) {
        let bun: Answer;
        try {
          const done = await daemon.listenWithSquatterFallback(configured, (p) => {
            if ((taken as readonly number[]).includes(p)) throw Object.assign(new Error("in use"), { code: "EADDRINUSE" });
            return p;
          }, async () => verdict as any);
          bun = { ok: done };
        } catch (e) { bun = { error: (e as Error).message }; }
        expect(await rust("daemon_state.listen", configured, taken, verdict)).toEqual(bun);
      }
    }
  });
});

describe("lifecycle hooks", () => {
  test("parsing the file", async () => {
    const configs = [null, "", "  ", "[]", "{}", '{"hooks":1}', "3", "null", '{"hooks":[1,null,"x",[],{}]}',
      JSON.stringify({ hooks: [{ event: "nope", cmd: "x" }, { event: { a: 1 }, cmd: "x" }, { event: "pre-tool" }, { event: "pre-tool", cmd: "  " },
        { event: "pre-tool", cmd: "a", tool: "bash|x", timeoutMs: 1.5 }, { event: "turn-end", cmd: "b", tool: "bash", timeoutMs: -1 }, { event: "post-tool", cmd: "c", tool: 3, timeoutMs: "9" },
        { event: "node-run", cmd: "d", timeoutMs: 1e9 }, { event: "task-deliver", cmd: "e", timeoutMs: 1e9 }, { event: "pre-tool", cmd: "f", tool: "", timeoutMs: null }] }),
      JSON.stringify([{ event: "session-start", cmd: "g" }])];
    for (const raw of configs) await same("lifecycle_hooks.parse", [raw], () => hooks.parseHooksConfig(raw));
    const broken = hooks.parseHooksConfig("{");
    const got = await ok("lifecycle_hooks.parse", "{");
    expect(got.hooks).toEqual(broken.hooks);
    expect(got.warnings.length).toBe(1);
    expect(got.warnings[0].startsWith("hooks.json is not valid JSON: ")).toBe(true);
  });

  test("what stdout can ask", async () => {
    for (const out of ["", "text", '{"decision":"block","reason":" go "}', '{"decision":"block","reason":""}', '{"decision":"allow","reason":"r"}', '{"hookSpecificOutput":{"updatedInput":{"a":1}}}',
      '{"hookSpecificOutput":{"updatedInput":[1]}}', '{"hookSpecificOutput":{"additionalContext":" c "}}', '{"hookSpecificOutput":{"additionalContext":"  "}}', '[1]', "{} {}", ' \n{"decision":"block","reason":"r"}\n ']) {
      await same("lifecycle_hooks.stdout", [out], () => ({
        continueWith: hooks.continuationFromStdout(out) ?? null, updatedInput: hooks.updatedInputFromStdout(out) ?? null, additionalContext: hooks.additionalContextFromStdout(out) ?? null,
      }));
    }
  });

  test("running hooks: verdicts, rewrites, context, continuation, ceilings", async () => {
    const at = join(ROOT, "hooks.json");
    const scenarios: Array<{ config: object[]; events: Array<[string, Record<string, unknown>]> }> = [
      { config: [{ event: "task-deliver", cmd: "echo nope >&2; exit 2" }], events: [["task-deliver", {}], ["turn-end", {}]] },
      { config: [{ event: "task-deliver", cmd: "echo on-stdout; exit 3" }], events: [["task-deliver", {}]] },
      { config: [{ event: "task-deliver", cmd: "exit 4" }], events: [["task-deliver", {}]] },
      { config: [{ event: "task-deliver", cmd: "kill -9 $$" }], events: [["task-deliver", {}]] },
      { config: [{ event: "pre-tool", cmd: 'printf \'{"hookSpecificOutput":{"updatedInput":{"command":"%s"}}}\' "$TOPICS_HOOK_REWRITE"' },
          { event: "pre-tool", cmd: "grep -q '\"command\":\"1\"' || { echo not-rewritten >&2; exit 1; }" }], events: [["pre-tool", { tool_name: "bash", tool_input: { command: "x" } }]] },
      { config: [{ event: "pre-tool", tool: "bash|edit", cmd: "exit 1" }], events: [["pre-tool", { tool_name: "read" }], ["pre-tool", { tool_name: "edit" }], ["pre-tool", {}]] },
      { config: [{ event: "post-tool", cmd: "echo '{\"hookSpecificOutput\":{\"additionalContext\":\"one\"}}'" }, { event: "post-tool", cmd: "echo bad >&2; exit 1" },
          { event: "post-tool", cmd: "echo '{\"hookSpecificOutput\":{\"additionalContext\":\"two\"}}'" }], events: [["post-tool", {}]] },
      { config: [{ event: "turn-end", cmd: "echo plain" }, { event: "turn-end", cmd: "echo '{\"decision\":\"block\",\"reason\":\"again\"}'" }, { event: "turn-end", cmd: "exit 1" }], events: [["turn-end", { stop_hook_active: true }]] },
      { config: [{ event: "turn-end", cmd: "echo '{\"decision\":\"block\",\"reason\":\"when\"}'" }, { event: "turn-end", cmd: "echo '{\"decision\":\"block\",\"reason\":\"card\"}'", endOfWork: true }, { event: "turn-end", cmd: "echo red >&2; exit 1" }], events: [["turn-end", {}]] },
      { config: [{ event: "task-deliver", cmd: "cat >&2; exit 1" }], events: [["task-deliver", { session_id: "s", cwd: ROOT, n: 1.0 }]] },
      { config: [{ event: "task-deliver", cmd: "exit 1" }], events: [["task-deliver", { cwd: "/no/such/dir" }]] },
      { config: [{ event: "task-deliver", cmd: "sleep 5", timeoutMs: 300 }], events: [["task-deliver", {}]] },
      { config: [{ event: "task-deliver", cmd: "trap '' TERM; (sleep 3) & sleep 3", timeoutMs: 300 }], events: [["task-deliver", {}]] },
    ];
    for (const { config, events } of scenarios) {
      writeFileSync(at, JSON.stringify({ hooks: config }));
      const logs: string[] = [];
      const runner = hooks.createLifecycleHooks({ file: at, log: (m) => logs.push(m), trace: () => {} });
      const outcomes = [];
      for (const [event, payload] of events) outcomes.push([await runner.run(event as any, payload as any), runner.declares!(event as any)]);
      const started = Date.now();
      const got = await ok("lifecycle_hooks.run", at, events);
      expect(Date.now() - started).toBeLessThan(2500);
      expect(got.outcomes).toEqual(JSON.parse(JSON.stringify(outcomes)));
      // A start failure is worded by the runtime.
      const words = (l: string) => l.replace(/could not start: .*\)|spawn failed: .*\)/, "start failure)");
      expect(got.logs.map(words)).toEqual(logs.map(words));
    }
  }, 30_000);

  test("the file: absent, broken (one warning), edited between events", async () => {
    const at = join(ROOT, "hooks-edit.json");
    const events = [["task-deliver", {}], ["task-deliver", {}]];
    expect(await ok("lifecycle_hooks.run", at, events)).toEqual({ outcomes: [[{ ok: true }, false], [{ ok: true }, false]], logs: [] });
    writeFileSync(at, '{"hooks": 5}');
    const got = await ok("lifecycle_hooks.run", at, events);
    expect(got.logs).toEqual([`[lifecycle-hooks] ${at}: hooks.json must be an object with a "hooks" array`]);
    writeFileSync(at, JSON.stringify({ hooks: [{ event: "task-deliver", cmd: `echo '{"hooks":[]}' > '${at}'; exit 1` }] }));
    const edited = await ok("lifecycle_hooks.run", at, events);
    expect(edited.outcomes.map((o: any) => o[0].ok)).toEqual([false, true]);
  });
});
