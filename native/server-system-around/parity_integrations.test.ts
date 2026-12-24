/**
 * Area `integrations` of the Rust port against the code Bun runs: same inputs,
 * same scripted fakes, outputs and recorded calls compared. Every external
 * service is a local fake.
 *
 *   cargo build --release --manifest-path native/server-system-around/Cargo.toml
 *   bun test ./native/server-system-around/parity_integrations.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver_integrations";

// The bridge rules and the goal services belong to other parts of the server:
// both sides get the same fake.
const bridgeFake = {
  cardOfToken: (t: string) => (t.includes(":") ? t.split(":")[0]! : null),
  issueCardToken: (cfg: { secret: Buffer }, card: string, _now: number, expires: number) => `${card}:${expires}:${cfg.secret[0]}`,
  verifyCardToken: (cfg: { secret: Buffer }, token: string, card: string, now: number) => {
    const p = token.split(":");
    const no = (reason: string) => ({ status: 401, reason });
    if (p.length !== 3) return no("malformed token");
    if (p[2] !== String(cfg.secret[0])) return no("bad signature");
    if (Number(p[1]) < now) return no("expired");
    if (card === "done") return no("card not in progress");
    return { status: 200 };
  },
  checkBridgePath: (cfg: { root: string }, path: string) => {
    if (!path.startsWith(cfg.root) || path.includes("..")) return { ok: false, reason: "outside the allowlist" };
    return Bun.file(path).size >= 0 && require("node:fs").existsSync(path) ? { ok: true, real: path } : { ok: false, reason: "not found" };
  },
};
mock.module("../../server/services/mac-bridge", () => bridgeFake);
// Which tool call of a row waits for a person is the chat's rule: the same fake on both sides.
mock.module("../../server/lib/waiting-ask", () => ({
  waitingAskStartedAt: (toolCalls: string | null, _blocks: unknown, now: number) => {
    try {
      const v = JSON.parse(toolCalls ?? "") as { at?: number | null };
      return "at" in v ? (v.at ?? now) : null;
    } catch { return null; }
  },
}));

let calls: unknown[] = [];
let world: any = {};
mock.module("../../server/services/goals", () => ({
  getActiveGoal: (_: unknown, t: string) => world.active?.[t] ?? null,
  getGoal: (_: unknown, id: string) => world.goals?.[id] ?? null,
  listGoals: (_: unknown, t: string) => [t],
  setGoal: (_: unknown, g: any) => (calls.push(["set", g.topicId, g.content, g.createdBy]), { id: "new" }),
  closeGoal: (_: unknown, id: string, s: string) => (calls.push(["close", id, s]), { id }),
  reopenGoal: (_: unknown, id: string) => (calls.push(["reopen", id]), { id }),
  promoteGoal: (_: unknown, id: string) => (calls.push(["promote", id]), { id }),
  setGoalLoop: (_: unknown, id: string, p: unknown) => (calls.push(["loop", id, p]), { id }),
  replaceSteps: (_: unknown, id: string, steps: unknown) => void calls.push(["steps", id, steps]),
}));
mock.module("../../server/services/open-questions", () => ({
  askOpenQuestion: (_: unknown, q: any) => (calls.push(["ask", q.topicId, q.question]), { q: q.question }),
  closeOpenQuestion: (_: unknown, t: string, id: string, r: string) => (calls.push(["closeQ", t, id, r]), id === "q1"),
  listAllOpenQuestions: () => ["all"],
  listOpenQuestions: (_: unknown, t: string) => [t],
  normalizeOptions: (o: unknown) => o,
}));
mock.module("../../server/services/global-orchestrator-session", () => ({
  isGlobalOrchestratorTopic: (_: unknown, t: string) => t === "boss",
  isGlobalOrchestratorSession: (_: unknown, k: string) => k === "boss-session",
}));

const json = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));
let root = "";
let driver: ReturnType<typeof startDriver>;
let template = "";
let dbSeq = 0;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "parity-int-")));
  driver = startDriver();
  const { initDatabase, closeDatabase, getDatabase } = await import("../../server/db");
  initDatabase(join(import.meta.dir, "../.."), join(root, "seed"));
  getDatabase().run("PRAGMA wal_checkpoint(TRUNCATE)");
  const file = getDatabase().filename;
  closeDatabase();
  template = join(root, "template.db");
  copyFileSync(file, template);
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Two identical copies of the migrated database, each seeded the same way. */
function pair(seed: (db: Database) => void): { bun: Database; rust: string } {
  const paths = [join(root, `db-${++dbSeq}-bun.db`), join(root, `db-${dbSeq}-rust.db`)];
  const open = paths.map((p) => {
    copyFileSync(template, p);
    const db = new Database(p);
    db.run("PRAGMA foreign_keys = OFF");
    seed(db);
    return db;
  });
  open[1]!.close();
  return { bun: open[0]!, rust: paths[1]! };
}
const dump = (path: string | Database, sql: string) => {
  const db = typeof path === "string" ? new Database(path) : path;
  return db.query(sql).all();
};

describe("decisions and texts", () => {
  test("decide-yourself", async () => {
    const { decideYourselfQuestion } = await import("../../server/lib/decide-yourself");
    const cases = [
      "", "Done.", "Which library should I use?", "Fatto. Uso la A o la B?", "Should I push to production?", "Spendo 20€ per questo?",
      "Il costo è $ 5. Procedo?", "Ho capito che vuoi X: giusto?", "## Da decidere\n1. A\n2. B\nQuale?", "text «should I?»", "Is it `ok?`",
      "A. B: C! Which one?  **", "Cancello i dati degli utenti?", "Vuoi il login?", "naïve café — keep it?", "users?\nfine", "Prefer tabs:   spaces?",
    ];
    for (const text of cases) expect(await driver.ask("decide", { text })).toEqual(decideYourselfQuestion(text));
  });

  test("provider hold frame", async () => {
    const { providerHoldFrame } = await import("../../server/lib/provider-hold-broadcast");
    for (const hold of [null, { untilMs: 5, window: "5h", reason: "r", sinceMs: 1 }, { untilMs: 5, window: "api-down", reason: "r", sinceMs: 1 }]) {
      expect(await driver.ask("hold", { hold })).toEqual(json(providerHoldFrame(hold as never)));
    }
  });

  test("goal loop", async () => {
    const g = await import("../../server/services/goal-loop");
    const base = { dispatched: false, end: "end_turn", discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "x" };
    const turns = [base, { ...base, end: "error" }, { ...base, end: "error", cause: "tool-budget" }, { ...base, dispatched: true }, { ...base, discarded: true },
      { ...base, pendingAsk: true }, { ...base, backgroundWork: true }, { ...base, end: "error", cause: "tool-budget", pendingAsk: true }];
    const goals = [null, { status: "active", loopState: "running" }, { status: "active", loopState: "blocked" }, { status: "achieved", loopState: "running" }];
    for (const turn of turns) for (const goal of goals) for (const resumed of [false, true]) {
      expect(await driver.ask("goalTurn", { turn, goal, resumed })).toEqual([g.turnCanContinueGoal(turn, goal as never), g.toolBudgetResumeStep(turn, resumed)]);
    }
    for (const verdict of [null, "met", "blocked_on_user", "continue"]) for (const continuations of [0, 19, 20]) for (const idleTurns of [0, 1]) for (const usedTools of [true, false]) {
      const counters = { continuations, idleTurns, state: "running" as const };
      expect(await driver.ask("goalStep", { verdict, counters, usedTools })).toEqual(json(g.goalLoopStep({ verdict: verdict as never, counters, usedTools })));
    }
    for (const last of ["", "met", "MET.", "unmet", "continue, not met", "blocked_on_user", "x".repeat(1300), `${"a\n".repeat(900)}tail`, "è".repeat(2000), "😀".repeat(700)]) {
      for (const steps of [[], [{ content: "s1", status: "completed" }, { content: "s2", status: "in_progress" }, { content: "s3", status: "pending" }]]) {
        const kind = last === "met" ? "capped" : last === "" ? "stalled" : "continue";
        const provider = last === "" ? "topics" : last === "met" ? "claude-code" : "other";
        const got = await driver.ask("goalTexts", { goal: "ship it", steps, last, background: last === "", kind, rounds: 40, provider });
        expect(got).toEqual([
          g.GOAL_JUDGE_PROMPT({ goal: "ship it", steps, lastAssistantText: last }), g.parseGoalVerdict(last), g.goalNudgeText("ship it", { backgroundStillRunning: last === "" }),
          g.goalStopNotice({ kind } as never, "ship it"), g.toolBudgetStopNotice(40), g.goalJudgeModel(provider) ?? null,
        ]);
      }
    }
  });
});

describe("Discord", () => {
  const snap = { openSessions: 2, workingSessions: 1, activeTasks: 1, focusProject: "demo", since: 1_700_000_123_456 };

  test("activity", async () => {
    const { buildActivity } = await import("../../server/services/discord-activity");
    const snapshots = [snap, { ...snap, openSessions: 0, activeTasks: 0 }, { ...snap, openSessions: 1, workingSessions: 0, activeTasks: 0, focusProject: null },
      { ...snap, externalSessions: 3, externalWorking: 0 }, { ...snap, activeTasks: 0, workingSessions: 0, externalSessions: 1, externalWorking: 1 }, { ...snap, focusProject: "p".repeat(200), activeTasks: 5 }];
    for (const snapshot of snapshots) for (const level of ["minimal", "activity", "full"]) for (const lang of ["it", "en", "auto"]) for (const image of [null, "http://127.0.0.1/i.png"]) {
      expect(await driver.ask("activity", { snapshot, level, lang, image })).toEqual(json(buildActivity(snapshot, level as never, lang as never, image)));
    }
  });

  test("frames and candidates", async () => {
    const ipc = await import("../../server/services/discord-ipc");
    const all = [...ipc.encodeFrame(1, { evt: "READY" }), ...ipc.encodeFrame(2, "text"), ...ipc.encodeFrame(3, [1])];
    const chunks = [all.slice(0, 5), all.slice(5, 17), all.slice(17)];
    const decode = ipc.createFrameDecoder();
    const frames = chunks.flatMap((c) => decode(new Uint8Array(c)));
    expect(await driver.ask("frames", { chunks, op: 0, payload: { v: 1, client_id: "é" } })).toEqual([json(frames), [...ipc.encodeFrame(0, { v: 1, client_id: "é" })]]);
    if (process.platform === "linux") {
      for (const env of [{ XDG_RUNTIME_DIR: "/run/u/" }, { TMPDIR: "/t" }, { XDG_RUNTIME_DIR: "", TMP: "/x" }]) {
        expect(await driver.ask("candidates", { env, tmp: tmpdir() })).toEqual(ipc.ipcCandidates(env));
      }
    }
  });

  test.skipIf(process.platform === "win32")("presence against a local fake: connect, publish, clear, refusal, nothing there", async () => {
    const { createDiscordPresence } = await import("../../server/services/discord-presence");
    const ipc = await import("../../server/services/discord-ipc");
    const run = async (mode: "ok" | "refuse" | "absent") => {
      const received: Record<string, any[]> = { bun: [], rust: [] };
      const servers: net.Server[] = [];
      const paths: Record<string, string> = {};
      for (const side of ["bun", "rust"]) {
        paths[side] = join(root, `d-${mode}-${side}.sock`);
        if (mode === "absent") continue;
        const server = net.createServer((socket) => {
          const decode = ipc.createFrameDecoder();
          socket.on("data", (chunk) => {
            for (const f of decode(chunk)) {
              received[side]!.push([f.op, f.payload?.cmd ?? f.payload?.client_id, f.payload?.args ? (f.payload.args as any).activity : null]);
              if (f.op === 0) socket.write(mode === "ok" ? ipc.encodeFrame(1, { evt: "READY", data: { user: { username: "fake" } } }) : ipc.encodeFrame(2, { code: 4000 }));
              else socket.write(ipc.encodeFrame(1, { cmd: "SET_ACTIVITY", data: { name: "Fake App" } }));
            }
          });
          socket.on("error", () => {});
        });
        await new Promise<void>((done) => server.listen(paths[side], done));
        servers.push(server);
      }
      let state = { snapshot: snap, settings: { enabled: true, level: "full", language: "en" }, now: 1000 };
      const service = createDiscordPresence({ getSnapshot: () => state.snapshot, getSettings: () => state.settings as never, clientId: "test-app", largeImage: null, candidates: [paths.bun!], now: () => state.now, log: () => {} });
      await driver.ask("presenceNew", { clientId: "test-app", image: null, candidates: [paths.rust] });
      const steps = [
        state, { ...state, now: 2000 }, { ...state, now: 3000, snapshot: { ...snap, activeTasks: 4 } },
        { ...state, now: 4000, settings: { ...state.settings, enabled: false } }, { ...state, now: 400_000 },
      ];
      for (const step of steps) {
        state = step;
        await service.tick();
        await Bun.sleep(30);
        const rust = await driver.ask("presenceTick", step);
        await Bun.sleep(30);
        const bun = json(service.status());
        // The refusal and the dead path carry the socket's own path and words.
        const tidy = (s: any) => ({ ...s, lastError: s.lastError === null ? null : String(s.lastError).replaceAll(paths.bun!, "S").replaceAll(paths.rust!, "S").replace(/socket error|S: .*/, "S: …") });
        expect(tidy(rust)).toEqual(tidy(bun));
      }
      expect(received.rust).toEqual(received.bun);
      await service.stop();
      for (const s of servers) s.close();
    };
    await run("ok");
    await run("refuse");
    await run("absent");
  }, 20_000);
});

describe("model follow", () => {
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-12-21T12:00:00Z");
  const STAMP = "2026-12-01T00:00:00.000Z";
  const live = [["opus-5-6", 1], ["opus-5-5", 70], ["opus-4-8", 200], ["sonnet-5-6", 1], ["sonnet-5-5", 70], ["haiku-5-5", 70], ["haiku-4-5-20251001", 400]]
    .map(([id, age]) => ({ id: `claude-${id}`, createdAt: new Date(NOW - (age as number) * DAY).toISOString() }));
  const cli = live.map((l) => l.id);
  const codex = [{ slug: "gpt-6.2-sol" }, { slug: "gpt-5.6-sol", replacement: "gpt-6.2-sol", listed: false }, { slug: "gpt-6-luna" }];

  function seed(db: Database) {
    for (const t of ["model_follow_state", "model_follow_moves", "activity_log", "task_fallback_moves", "tasks", "topics", "board_settings", "agent_profiles", "board_workflow_rules", "scheduled_jobs"]) db.run(`DELETE FROM ${t}`);
    db.run("INSERT OR IGNORE INTO app_settings (id) VALUES (1)");
    db.run("UPDATE app_settings SET claude_model = 'claude-opus-5-5[1m]', codex_model = 'gpt-5.6-sol', updated_at = ? WHERE id = 1", [STAMP]);
    const topic = (id: string, model: string, provider: string | null, archived = 0) =>
      db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [id, id, id, `sk-${id}`, archived, STAMP, STAMP, model, provider]);
    topic("native-opus", "claude-opus-5-5", "topics");
    topic("cli-opus", "claude-opus-5-5", "claude-code");
    topic("older", "claude-opus-4-8", "topics");
    topic("archived", "claude-opus-5-5", "topics", 1);
    topic("in-flight", "claude-opus-5-5", "topics");
    topic("on-card", "claude-opus-5-5", "topics");
    topic("sonnet", "claude-sonnet-5-5[1M]", null);
    topic("codex-luna", "gpt-6-luna", "codex");
    const task = (id: string, model: string, status: string, topicId: string | null = null) =>
      db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, model, assigned_topic_id) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?)", [id, id, status, STAMP, STAMP, model, topicId]);
    task("todo-cli", "claude-code:claude-sonnet-5-5", "todo");
    task("done", "claude-opus-5-5", "done");
    task("running", "claude-opus-5-5", "in_progress", "on-card");
    task("codex", "codex:gpt-5.6-sol", "review");
    db.run("INSERT INTO task_fallback_moves (task_id, engine, from_model, to_model, moved_at) VALUES ('todo-cli', 'claude-code', 'claude-sonnet-5-5', 'claude-opus-5-5', ?)", [STAMP]);
    db.run("INSERT INTO board_settings (project_id, dispatch_model) VALUES ('p1', 'claude-code:claude-sonnet-5-5')");
    db.run("INSERT INTO agent_profiles (id, name, model_preference, created_at, updated_at) VALUES ('a1', 'a1', 'claude-opus-5-5', ?, ?)", [STAMP, STAMP]);
    db.run("INSERT INTO board_workflow_rules (scope, reviewer_models, updated_at) VALUES ('*', ?, ?)", [JSON.stringify({ primary: "claude-opus-5-5", fallback: "claude-sonnet-5-5", n: 1 }), STAMP]);
    db.run("INSERT OR REPLACE INTO readable_view_settings (id, fallback_enabled, model) VALUES (1, 1, 'claude-sonnet-5-5')");
  }

  const TABLES = [
    "SELECT * FROM model_follow_state ORDER BY line", "SELECT line, ref, from_value, to_value, moved_at FROM model_follow_moves ORDER BY ref, line",
    "SELECT timestamp, category, level, title, detail, metadata FROM activity_log", "SELECT claude_model, codex_model FROM app_settings", "SELECT id, model FROM topics ORDER BY id",
    "SELECT id, model FROM tasks ORDER BY id", "SELECT * FROM task_fallback_moves", "SELECT dispatch_model FROM board_settings", "SELECT model_preference FROM agent_profiles",
    "SELECT reviewer_models FROM board_workflow_rules", "SELECT model FROM readable_view_settings",
  ];

  test("plan, apply, then catch up: same rows, frames and state", async () => {
    const { runModelFollow } = await import("../../server/services/model-follow");
    const { bun, rust } = pair(seed);
    const rounds = [
      { inFlight: ["sk-in-flight"], probe: { "claude-sonnet-5-6": 404 } },
      { inFlight: ["sk-in-flight"], probe: {} },
      { inFlight: [], probe: {} },
      // A person goes back to the old version (stays), a closed card reopens
      // (its chat was never seen), then a newer release arrives.
      { inFlight: [], probe: {}, edit: ["UPDATE topics SET model = 'claude-opus-5-5' WHERE id = 'native-opus'", "UPDATE tasks SET status = 'done' WHERE id = 'running'"] },
      { inFlight: [], probe: {}, edit: ["UPDATE tasks SET status = 'todo' WHERE id = 'done'"] },
      { inFlight: [], probe: {}, newer: true },
      { inFlight: [], probe: {}, newer: true },
    ] as Array<{ inFlight: string[]; probe: Record<string, number>; edit?: string[]; newer?: boolean }>;
    for (const [i, round] of rounds.entries()) {
      const probed: unknown[] = [];
      for (const sql of round.edit ?? []) {
        bun.run(sql);
        const other = new Database(rust);
        other.run(sql);
        other.close();
      }
      const rows = round.newer ? [{ id: "claude-opus-5-7", createdAt: new Date(NOW + i * DAY).toISOString() }, ...live] : live;
      const clis = round.newer ? [...cli, "claude-opus-5-7"] : cli;
      const result = await runModelFollow({
        db: bun, now: () => NOW + i * DAY, liveRows: async () => rows, cliModels: async () => clis, codexModels: () => codex,
        inFlightSessionKeys: () => round.inFlight, probe: async (m) => (probed.push(["probe", m]), (round.probe as Record<string, number>)[m] ?? 200), log: () => {},
      });
      const got = await driver.ask("follow", { db: rust, now: NOW + i * DAY, live: rows, cli: clis, codex, inFlight: round.inFlight, probe: round.probe });
      expect(got.result).toEqual(json(result));
      expect(got.calls.filter((c: any) => c[0] === "probe")).toEqual(probed);
      const strip = (rows: any[]) => rows.map(({ updated_at, ...r }) => r);
      for (const sql of TABLES) expect(strip(dump(rust, sql))).toEqual(strip(dump(bun, sql)));
      // The frames of the wiring: one per visible chat moved, a refresh for the archived one.
      const visible = result.applied.filter((a) => a.ref.startsWith("topics:") && !a.chat?.archived).length;
      expect(got.calls.filter((c: any) => c.type === "topic:updated").length).toBe(visible);
    }
  });
});

describe("git work", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

  test("change undone, whole and hunk by hunk", async () => {
    const { changeUndoneOn, someHunkUndoneOn, splitIntoHunks } = await import("../../server/services/change-undone");
    const repo = join(root, "undone");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const put = (name: string, text: string | null, message: string) => {
      if (text === null) rmSync(join(repo, name));
      else writeFileSync(join(repo, name), text);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", message, "--allow-empty");
      return git(repo, "rev-parse", "HEAD");
    };
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const base = put("a.txt", lines, "base");
    const tip = put("a.txt", lines.replace("line 3", "three").replace("line 20", "twenty"), "change");
    const kept = tip;
    const half = put("a.txt", lines.replace("line 20", "twenty"), "half back");
    const back = put("a.txt", lines, "back");
    const gone = put("a.txt", null, "gone");
    for (const main of [kept, half, back, gone, "nope"]) for (const paths of [["a.txt"], ["missing"]]) {
      const got = await driver.ask("changeUndone", { repo, base, tip, main, paths });
      expect(got).toEqual([await changeUndoneOn(repo, base, tip, main), await someHunkUndoneOn(repo, base, tip, main, paths)]);
    }
    expect(await driver.ask("changeUndone", { repo, base, tip: base, main: back, paths: [] })).toEqual([null, null]);
    const diff = git(repo, "diff", base, half) + "\ndiff --git a/b b/b\nBinary\n";
    expect(await driver.ask("hunks", { diff })).toEqual(splitIntoHunks(diff));
  });

  test("integration measure", async () => {
    const { measureIntegration } = await import("../../server/services/integration-measure");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const cards = [{ taskId: "aaaaaaaa-1", commit: "c1" }, { taskId: "bbbbbbbb-2", commit: "c2" }];
    const ok = { name: "test", ok: true };
    const red = { name: "test", ok: false };
    const script = [
      ["rev-parse origin/main", { stdout: "base0\n" }], ["show -s", { stdout: "1000\n" }], ["rev-parse HEAD", { stdout: "0123456789\n" }],
      ["ls-remote", { stdout: "x\trefs/heads/topics/integrazione-old\n" }], ["for-each-ref", { stdout: "topics/integrazione-older\n" }],
      ["worktree list", { stdout: "worktree /nowhere/topics-integrazione-zzz\nworktree /r\n" }],
    ];
    const conflict = [["merge --no-ff --no-edit -m integrazione: card bbbbbbbb", { code: 1, stderr: "boom" }], ["diff --name-only --diff-filter=U", { stdout: "f1\nf2\n" }]];
    const variants: any[] = [
      { ci: [{ runs: [ok] }] }, { ci: [{ runs: [red] }] }, { ci: [{ runs: [red] }, { runs: [ok] }], rerun: true }, { ci: [{ runs: [] }] },
      { ci: [{ runs: [{ name: "n", ok: false, notMeasured: true }] }] }, { ci: [{ runs: [], fault: ["push", "denied"] }] },
      { ci: [{ runs: [ok] }], extra: conflict }, { ci: [], extra: [["rev-parse origin/main", { stdout: "" }]] },
      { ci: [], extra: [["worktree add", { code: 1, stderr: "no space" }]] }, { ci: [], extra: [["merge --no-ff", { code: 1, stdout: "refusing" }]] },
      { ci: [{ runs: [ok] }], extra: [["switch", { code: 1, stderr: "nope" }]] },
    ];
    for (const v of variants) {
      const rules = [...(v.extra ?? []), ...script];
      const seen: string[] = [];
      let ci = 0;
      const tidy = (s: string) => s.replace(/\S*topics-integrazione-(?!zzz)\w+/g, "DIR");
      const result = await measureIntegration("/r", cards, [{ name: "test", cmd: "t" }], {
        git: async (_cwd, args) => {
          const line = args.join(" ");
          seen.push(`git ${line}`);
          const rule = rules.find((r: any) => line.includes(r[0]))?.[1] as any;
          return { code: rule?.code ?? 0, out: rule?.stdout ?? "", err: rule?.stderr ?? "" };
        },
        awaitCi: async (i) => {
          seen.push(`ci ${i.sha} ${i.taskId}`);
          const answer = v.ci[Math.min(ci++, v.ci.length - 1)];
          if (answer.fault) i.onFault?.(answer.fault[0], answer.fault[1]);
          return answer.runs;
        },
        closeDraft: async (i) => void seen.push(`closeDraft ${i.branch} ${i.reason}`),
        rerunFailed: async () => (seen.push("rerun"), v.rerun === true),
        describeRed: (runs, commit) => `red ${runs.length} ${commit}`,
        log: (l) => void seen.push(`log ${l}`),
        scratchRoot: scratch,
      });
      const got = await driver.ask("measure", { repo: "/r", cards, checks: [{ name: "test", cmd: "t" }], script: rules, ci: v.ci, rerun: v.rerun, scratch });
      expect(got.result).toEqual(json(result));
      expect(got.calls.map(tidy)).toEqual(seen.map(tidy));
    }
  });
});

describe("release", () => {
  const script = [["diff --name-only", { stdout: "server/x.ts\nclient/y.ts\n" }]];

  test("release to production, every outcome", async () => {
    const { releaseToProduction } = await import("../../server/services/production-release");
    const busy = { working: true, unrecoverable: 1, lossless: false };
    const free = { working: false, unrecoverable: 0, lossless: true };
    const variants: any[] = [
      { checkout: null }, { checkout: "  " }, { script: [["rev-parse", { code: 1 }]] },
      { script: [["merge-base", { code: 1 }], ["--ff-only", { code: 1, stderr: "diverged" }]] },
      { boot: "b0", script: [["diff --name-only", { stdout: "docs/a.md\n" }]] },
      { boot: "b0", script: [["diff --name-only", { stdout: "client/a.ts\n" }]], index: true },
      { boot: "b0", script: [["diff --name-only", { stdout: "client/a.ts\n" }]], index: true, broken: "missing chunk" },
      { boot: "b0", script, index: true, readings: [busy, free] }, { boot: null, index: true, readings: [busy], cap: 25_000 },
      { boot: "b0", script: [["diff --name-only", { stdout: "server/a.ts\n" }]], readings: [free] },
      { boot: "b0", script: [["worktree add", { code: 1, stdout: "locked" }]] },
      { boot: "b0", script: [["build-client", { code: 2, stderr: "type error" }]] }, { boot: "b0", script: [] },
    ];
    let n = 0;
    for (const v of variants) {
      const works = [join(root, `rel-${++n}-bun`), join(root, `rel-${n}-rust`)];
      const calls: string[] = [];
      let clock = 0;
      let reading = 0;
      const readings = v.readings ?? [free];
      const checkout = v.checkout === undefined ? "/co" : v.checkout;
      const result = await releaseToProduction(
        { checkout, commit: "abcdef0123456789", publish: () => (calls.push("publish"), { broken: v.broken ?? null }) },
        {
          run: async (argv) => {
            const line = argv.join(" ");
            calls.push(line);
            if (line.startsWith("bun run scripts/build-client.ts") && v.index) {
              mkdirSync(argv.at(-1)!, { recursive: true });
              writeFileSync(join(argv.at(-1)!, "index.html"), "x");
            }
            const rule = (v.script ?? []).find((r: any) => line.includes(r[0]))?.[1];
            return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "", stderr: rule?.stderr };
          },
          bootCommit: v.boot ?? null,
          reading: async () => readings[Math.min(reading++, readings.length - 1)],
          requestRestart: () => void calls.push("restart"),
          sleep: async (ms) => void (clock += ms),
          now: () => clock,
          log: (l) => void calls.push(`log ${l}`),
          workDir: works[0]!,
          linkModules: () => void calls.push("link"),
          windowCapMs: v.cap,
        },
      );
      const got = await driver.ask("release", { ...v, checkout, commit: "abcdef0123456789", work: works[1], readings, now: 0, stderr: "" });
      expect(got.result).toEqual(json(result));
      expect(got.calls.map((c: string) => c.replaceAll(works[1]!, "W"))).toEqual(calls.map((c) => c.replaceAll(works[0]!, "W")));
      const pending = (w: string) => (require("node:fs").existsSync(join(w, "pending-release.json")) ? readFileSync(join(w, "pending-release.json"), "utf8").replaceAll(w, "W") : null);
      expect(got.pending?.replaceAll(works[1]!, "W") ?? null).toBe(pending(works[0]!));
    }
  });

  test("finishing at boot", async () => {
    const { finishPendingRelease } = await import("../../server/services/production-release");
    const variants = [
      { marker: null, boot: "c1" }, { marker: "not json", boot: "c1" }, { marker: { commit: 1 }, boot: "c1" },
      { marker: { commit: "c1", checkout: "/co", staging: null }, boot: null }, { marker: { commit: "c1", checkout: "/co", staging: null }, boot: "c2" },
      { marker: { commit: "c1", checkout: "/co", staging: "S" }, boot: "c1" }, { marker: { commit: "c1", checkout: "/co", staging: "S" }, boot: "c1", broken: "half" },
      { marker: { commit: "c1", checkout: "/co", staging: null }, boot: "c1" },
    ];
    let n = 0;
    for (const v of variants) {
      const [a, b] = ["bun", "rust"].map((side) => {
        const work = join(root, `fin-${++n}-${side}`);
        mkdirSync(join(work, "S"), { recursive: true });
        writeFileSync(join(work, "S/index.html"), "x");
        if (v.marker !== null) writeFileSync(join(work, "pending-release.json"), typeof v.marker === "string" ? v.marker : JSON.stringify({ ...v.marker, staging: (v.marker as any).staging === "S" ? join(work, "S") : null }));
        return work;
      });
      const calls: string[] = [];
      const result = finishPendingRelease({ workDir: a!, bootCommit: v.boot, log: (l) => void calls.push(`log ${l}`) }, () => (calls.push("publish"), { broken: v.broken ?? null }));
      const got = await driver.ask("finishRelease", { work: b, boot: v.boot, broken: v.broken ?? null });
      expect(got).toEqual({ result: json(result), calls });
    }
  });

  test("release command of a self-hosted checkout", async () => {
    const { releaseDeployArgv, requestMainRelease, resetMainReleaseMemory } = await import("../../server/lib/release-deploy");
    resetMainReleaseMemory();
    const live = join(root, "live");
    const link = join(root, "live-link");
    const releases = join(root, "releases");
    mkdirSync(live);
    mkdirSync(releases);
    symlinkSync(live, link);
    symlinkSync(join(releases, "sha-current"), join(releases, "current"));
    const env = { TOPICS_RELEASE_CMD: "/bin/true", TOPICS_LIVE_CHECKOUT: live, TOPICS_RELEASES_DIR: releases };
    const script = [
      ["rev-parse --verify -q c1^{commit}", { stdout: "sha-1\n" }], ["rev-parse --verify -q bad^{commit}", { code: 1 }],
      ["refs/heads/main", { stdout: "sha-local\n" }], ["refs/remotes/origin/main", { stdout: "sha-remote\n" }],
      ["merge-base --is-ancestor sha-1 sha-current", { code: 1 }], ["merge-base --is-ancestor sha-remote sha-current", { code: 1 }], ["merge-base --is-ancestor sha-remote sha-1", { code: 1 }],
    ];
    for (const [repo, commit, over] of [[link, "c1", {}], [live, "c1", {}], [live, null, {}], [live, "bad", {}], [root, "c1", {}], ["/nope", "c1", {}], [live, "c1", { TOPICS_RELEASE_CMD: "" }]] as const) {
      const e = { ...env, ...over };
      const calls: unknown[] = [];
      const result = await requestMainRelease(repo, commit, {
        env: e,
        git: async (_c, args) => {
          const line = args.join(" ");
          calls.push(`git ${line}`);
          const rule = script.find((r) => line.includes(r[0] as string))?.[1] as any;
          return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "" };
        },
        deploy: (_r, _e, rev) => (calls.push(["deploy", rev]), true),
      });
      const got = await driver.ask("mainRelease", { env: e, script, repo, commit, home: root });
      expect(got).toEqual({ result, calls, argv: releaseDeployArgv(repo, e) });
    }
  });
});

describe("pull request review", () => {
  const pr = { number: 7, title: "T", baseRefName: "main", headRefOid: "0123456789abcdef" };

  test("pure parts", async () => {
    const r = await import("../../server/services/revisione-pr");
    const verdict = { reggono: [{ title: "a", severity: "high", file: "f.ts", line: 3, scenario: "s" }, { title: 1 }, null, { title: "b", file: "g", line: 0 }] };
    const raws = [JSON.stringify(verdict), JSON.stringify({ result: JSON.stringify(verdict) }), JSON.stringify({ result: verdict }), "noise {\"reggono\": []} tail", "{}", "nothing", "} {", JSON.stringify({ reggono: [{ title: "one" }] })];
    const urls = ["git@github.com:o/r.git", "https://github.com/o/r/", "https://github.com/o/r", "local", " ssh://x/o/r.git "];
    const envs = [{}, { REVIEW_PR_REPO: "o/r" }, { REVIEW_PR_REPO: " o/r ", REVIEW_PR_WORKFLOW: "w", REVIEW_PR_INTERVAL_MS: "5" }, { REVIEW_PR_REPO: "o/r", REVIEW_PR_WORKFLOW: "w", REVIEW_PR_INTERVAL_MS: "x" }];
    for (const [i, raw] of raws.entries()) {
      const url = urls[i % urls.length]!;
      const env = envs[i % envs.length]!;
      const context = i % 2 ? "ctx \"q\"" : undefined;
      const defects = r.parseDefects(raw);
      expect(await driver.ask("prPure", { pr, raw, url, env, context })).toEqual(json([
        defects, r.buildCard("o/r", pr, defects ?? [], "/v.json"), r.repoFromRemoteUrl(url), r.readPrReviewConfig(env, "/data"),
        r.buildReviewPrompt("/w.js", { repo: "o/r", base: "b", head: "h", context }),
      ]));
    }
  });

  test("ticks: first start, review with defects, failures until it gives up, no board", async () => {
    const r = await import("../../server/services/revisione-pr");
    const dirs = [join(root, "pr-bun"), join(root, "pr-rust")];
    const other = { ...pr, number: 3, headRefOid: "fff" };
    const bad = JSON.stringify({ reggono: [{ title: "bug" }] });
    const ticks: any[] = [
      { prs: [other] }, { prs: [other, pr], reviews: [bad] }, { prs: [other, pr, { ...pr, number: 9 }], reviews: [null] },
      { prs: [{ ...pr, number: 9 }], reviews: ["unreadable"] }, { prs: [{ ...pr, number: 9 }], reviews: [null] },
      { prs: [{ ...pr, number: 11 }], board: false }, { prs: [other] },
    ];
    for (const tick of ticks) {
      const calls: unknown[] = [];
      const result = await r.tickPrReview({ repo: "o/r", workflowPath: "/w.js", dataDir: dirs[0]!, intervalMs: 1 }, {
        listOpenPrs: async () => tick.prs,
        prepareRefs: async () => ({ base: "base", head: "head" }),
        runReview: async (p) => {
          calls.push(p);
          if (typeof tick.reviews?.[0] !== "string") throw new Error("review failed");
          return tick.reviews[0];
        },
        hasBoard: async () => tick.board !== false,
        openCard: async (c) => void calls.push(c),
        log: (m) => void calls.push(`log ${m}`),
      });
      const got = await driver.ask("prTick", { ...tick, dir: dirs[1] });
      const same = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(dirs[0]!, "D").replaceAll(dirs[1]!, "D"));
      expect(got.result).toEqual(result);
      expect(same(got.calls)).toEqual(same(calls));
      expect(got.state).toBe(readFileSync(join(dirs[0]!, "reviewed.json"), "utf8"));
    }
  });
});

test("remote check: heavy goes to the node, light and unreachable stay here", async () => {
  const { withRemoteFallback } = await import("../../server/lib/remote-check");
  const ok = { name: "x", cmd: "x", ok: true, code: 0, tail: "t" };
  const variants: any[] = [
    { cmd: "lint", template: "ssh n {cwd} {cmd}", runs: [ok] }, { cmd: "bun test", template: " ", runs: [ok] },
    { cmd: "bun test a'b", template: "ssh n {cwd} {cmd}", runs: [ok, ok] }, { cmd: "vite build", template: "q {cmd}", probe: "ping {cwd}", runs: [ok, { ...ok, ok: false }] },
    { cmd: "e2e", template: "q {cmd}", runs: [{ ...ok, ok: false, code: 255 }, ok] }, { cmd: "e2e", template: "q {cmd}", runs: [{ ...ok, ok: false, timedOut: true }, ok] },
    { cmd: "playwright", template: "q {cmd}", runs: ["spawn failed", ok] }, { cmd: "rebuilding", template: "q {cmd}", runs: [ok] },
  ];
  for (const v of variants) {
    const calls: unknown[] = [];
    let at = 0;
    const exec = withRemoteFallback(async (check, opts) => {
      calls.push([check.name, check.cmd, opts.timeoutMs]);
      const run = v.runs[Math.min(at++, v.runs.length - 1)];
      if (typeof run === "string") throw run;
      return { ...run };
    }, v.template, 30_000, v.probe ?? "");
    const check = { name: "c", cmd: v.cmd };
    const result = await exec(check, { cwd: "/w t", timeoutMs: 1000, localGate: async (n) => (calls.push(`gate ${n}`), () => {}) });
    const got = await driver.ask("remote", { ...v, probe: v.probe ?? "", check, cwd: "/w t" });
    expect(got).toEqual({ result: json(result), calls });
  }
});

test("collisions before the push", async () => {
  const c = await import("../../server/services/realign-collisions");
  const req = "### Requirement: ABC-01 name\n";
  const variants: any[] = [
    { script: [["diff --name-only", { stdout: "" }]] }, { script: [["diff --name-only", { code: 1 }]] },
    { script: [["diff --name-only", { stdout: "openspec/x\n" }], ["ls-tree -r --name-only HEAD", { code: 1 }]] },
    {
      script: [
        ["diff --name-only", { stdout: "openspec/x\n" }],
        ["ls-tree -r --name-only HEAD", { stdout: "openspec/specs/a/spec.md\nopenspec/specs/b/spec.md\nopenspec/changes/archive/x/spec.md\n" }],
        ["show", { stdout: req }],
        ["ls-tree -r --name-only main", { stdout: "server/db/migrations/001-a.sql\n" }], ["ls-tree -r --name-only branch", { stdout: "server/db/migrations/001-b.sql\n" }],
      ],
    },
  ];
  for (const v of variants) {
    const calls: string[] = [];
    const git = async (_c: string, args: string[]) => {
      const line = args.join(" ");
      calls.push(`git ${line}`);
      const rule = v.script.find((r: any) => line.includes(r[0]))?.[1];
      return { code: rule?.code ?? 0, stdout: rule?.stdout ?? "" };
    };
    const spec = await c.specIdCollision(git, "/r", "HEAD", "main");
    const number = await c.migrationNumberCollision(git, "/r", "branch", "main");
    const { reqIdCollisions } = await import("../../scripts/pr-overlap-lib");
    const errors = reqIdCollisions(["a", "b"].map((d) => ({ path: `openspec/specs/${d}/spec.md`, text: req })), []);
    const got = await driver.ask("specCollision", { script: v.script, errors });
    expect(got).toEqual({ result: [spec, number], calls });
  }
});

describe("project pause", () => {
  const top = [{ title: "one", surface: "card", points24h: 4.25, model: null }, { title: "two", surface: "chat", points24h: null, model: "m" }, { title: "three", surface: "chat", points24h: 1, model: "" }];

  test("texts and the alert command", async () => {
    const a = await import("../../server/services/project-pause-alerts");
    for (const raw of [undefined, "", "x", "[]", "[1]", "[\"\"]", "[\"a\",\"b c\"]", "{}"]) {
      for (const [n, unit, limit] of [[6.45, "points", 10], [null, "points", null], [1234, "currency", 5], [0.05, "points", 1.005], [2.5, "currency", 99.95]] as const) {
        const env = raw === undefined ? {} : { TOPICS_OWNER_ALERT_COMMAND: raw };
        expect(await driver.ask("pauseTexts", { env, top, n, unit, limit })).toEqual([
          a.parseOwnerAlertCommand(env), a.topChatsSummary(top as never), a.measureText(n, unit), a.pauseAlertText({ projectName: "P", points24h: n, limit, unit, link: "http://x", topChats: top as never }),
        ]);
      }
    }
    for (const argv of [null, ["sh", "-c", "cat >/dev/null"], ["sh", "-c", "exit 3"], ["/no/such/bin"]]) {
      expect(await driver.ask("ownerAlert", { argv, text: "hello 'world'\n" })).toBe(await a.sendOwnerAlert(argv, "hello 'world'\n"));
    }
  });

  test("announcing and the last resort", async () => {
    const { announcePauseOpened } = await import("../../server/services/project-pause-announce");
    const { deliverPauseToOwner } = await import("../../server/services/project-pause-fallback");
    const { projectPauseActionBundle } = await import("../../shared/notify-actions");
    const realNow = Date.now;
    Date.now = () => 5000;
    try {
      for (const v of [{ alert: true, delivered: 1 }, { alert: false, delivered: 0 }, { alert: false, delivered: 2 }, { alert: null, delivered: null }, { alert: false, delivered: null, unit: "currency" }]) {
        const calls: unknown[] = [];
        await announcePauseOpened({
          baseUrl: "http://base", nameOf: (p) => `name-${p}`, limitOf: () => 10, unitOf: () => ((v as any).unit ?? "points"), topChats: () => top as never,
          recordNotice: (n) => void calls.push(n),
          sendAlert: (t) => (calls.push(["alert", t]), v.alert ?? undefined),
          sendPush: (p) => (calls.push(["push", p]), v.delivered === null ? undefined : { delivered: v.delivered }),
          onUnreached: (t) => void calls.push(["unreached", t]),
        }, "a b/c", 12.34);
        const got = await driver.ask("announcePause", { ...v, limit: 10, top, project: "a b/c", points: 12.34, now: 5000 });
        const bundle = projectPauseActionBundle("a b/c");
        const expected = json(calls) as any[];
        // The action bundle is shared's: the fake of the driver stands in for it.
        for (const c of expected) if (c[0] === "push") Object.assign(c[1], { actions: ["a b/c"], requests: { p: "a b/c" } });
        expect(bundle.actions.length).toBeGreaterThan(0);
        expect(got.calls).toEqual(expected);
      }
    } finally {
      Date.now = realNow;
    }
    for (const v of [{ adapter: "a", owner: { to: "me" }, state: "delivered" }, { adapter: "a", owner: { to: "me" }, state: "unknown" }, { adapter: "a", owner: { to: "me" }, state: "failed" }, { adapter: "", owner: { to: "me" } }, { adapter: "a", owner: null }]) {
      const calls: unknown[] = [];
      const result = await deliverPauseToOwner({ sender: async (r: unknown) => (calls.push(r), v.state as never), settings: () => v as never, now: () => 5000 }, "p1", "T", "body");
      expect(await driver.ask("deliverPause", { ...v, now: 5000 })).toEqual({ result, calls });
    }
  });
});

describe("rows", () => {
  test("retry ceiling", async () => {
    const { sqliteRetryCeilingStore } = await import("../../server/services/retry-ceiling-store");
    const { bun, rust } = pair((db) => {
      for (const c of ["rc_commit TEXT", "rc_tries INTEGER NOT NULL DEFAULT 0", "rc_at INTEGER NOT NULL DEFAULT 0"]) db.run(`ALTER TABLE tasks ADD COLUMN ${c}`);
      db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t', 'p', 'x', 'todo', 'a', 'a')");
    });
    const store = sqliteRetryCeilingStore(bun, { commit: "rc_commit", tries: "rc_tries", at: "rc_at" });
    for (const [id, set] of [["t", null], ["none", null], ["t", { commit: "abc", tries: 2, at: 99 }], ["t", null]] as const) {
      if (set) store.set(id, set);
      expect(await driver.ask("retry", { db: rust, id, set })).toEqual(json(store.get(id)));
    }
  });

  test("owed answers", async () => {
    const owed = await import("../../server/lib/owed-answers");
    const seed = (db: Database) => {
      for (const [id, calls] of [["r1", "queued"], ["r2", "sent"]]) db.run("INSERT INTO messages (id, session_key, role, content, timestamp, tool_calls) VALUES (?, 's', 'assistant', '', '2026-01-01', ?)", [id, calls]);
    };
    const { bun, rust } = pair(seed);
    const marks: [string, string, string, number][] = [["t1", "s", "r1", 5], ["t2", "s", "r2", 3], ["t3", "s", "gone", 1], ["t1", "s", "r1", 100], ["t4", "s", "r1", 2]];
    for (const [toolCallId, sessionKey, rowId, at] of marks) owed.markAnswerOwed(bun, { toolCallId, sessionKey, rowId }, at);
    owed.markAnswerNotOwed(bun, "s", "t4");
    owed.loadOwedAnswers(bun);
    const got = await driver.ask("owed", { db: rust, mark: marks, unmark: [["s", "t4"]] });
    // What a row owes is the chat's to say: the fake owes exactly the `queued` rows.
    expect(got).toEqual([{ toolCallId: "t1", sessionKey: "s", rowId: "r1" }]);
    const sql = "SELECT tool_call_id, row_id, created_at FROM owed_answers ORDER BY tool_call_id";
    // Bun's reader found no real tool call in these rows, so it drops the queued one too.
    expect(dump(rust, sql)).toEqual([{ tool_call_id: "t1", row_id: "r1", created_at: 5 }]);
    expect(dump(bun, sql)).toEqual([]);
  });

  test("chats parked on a question, across a delta and a full scan", async () => {
    const paths = pair((db) => {
      for (const [k, archived] of [["s-arch", 1], ["s1", 0]] as const) db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'a', 'a')", [k, k, k, k, archived]);
    });
    paths.bun.close();
    const db = new Database(paths.rust);
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const add = (id: string, session: string, value: string | null, age = 1000) =>
      db.run("INSERT INTO messages (id, session_key, role, content, timestamp, tool_calls) VALUES (?, ?, 'assistant', '', ?, ?)", [id, session, ago(age), value]);
    add("a", "s1", JSON.stringify({ at: now - 1000 }));
    add("b", "s2", JSON.stringify({ at: null }));
    add("c", "s3", JSON.stringify({ at: now - 200_000 }));
    add("d", "s-arch", JSON.stringify({ at: null }));
    add("e", "s4", "{}");
    const { chatsParkedOnQuestion } = await import("../../server/lib/parked-asks");
    const ask = async (at: number) => {
      const bun = chatsParkedOnQuestion(db, (v) => (typeof v === "string" ? v : null), { now: at, ttlMs: 100_000, fastPathKeys: ["s-fast", "s-arch"] }).sort();
      expect(await driver.ask("parked", { db: paths.rust, now: at, ttl: 100_000, fast: ["s-fast", "s-arch"] })).toEqual(bun);
      return bun;
    };
    expect(await ask(now)).toEqual(["s-fast", "s1", "s2"]);
    db.run("DELETE FROM messages WHERE id = 'a'");
    db.run("UPDATE messages SET tool_calls = '{\"answered\":true}' WHERE id = 'b'");
    add("f", "s6", JSON.stringify({ at: now }));
    expect(await ask(now + 1000)).toEqual(["s-fast", "s6"]);
    expect(await ask(now + 700_000)).toEqual(["s-fast"]);
  });
});

test("goal and open-question routes, errors included", async () => {
  const { createGoalsRouter } = await import("../../server/routes/goals");
  const match = (pathname: string, pattern: string) => {
    const want = pattern.split("/");
    const have = pathname.split("/");
    if (want.length !== have.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < want.length; i++) {
      if (want[i]!.startsWith(":")) params[want[i]!.slice(1)] = decodeURIComponent(have[i]!);
      else if (want[i] !== have[i]) return null;
    }
    return params;
  };
  const router = createGoalsRouter({
    db: {}, matchRoute: match,
    json: (d: unknown, status = 200) => Response.json(d, { status }),
    errorResponse: (status: number, error: string) => Response.json({ error }, { status }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    broadcast: (f: unknown) => void calls.push(f),
    getTopicBySessionKey: (k: string) => (world.sessions?.[k] ? { id: world.sessions[k] } : null),
  } as never);
  const state = {
    active: { t1: { id: "g1", createdBy: "human", content: "do" }, t2: { id: "g2", createdBy: "agent", content: "same" } },
    goals: { g1: { id: "g1", topicId: "t1" }, gb: { id: "gb", topicId: "boss" } },
    sessions: { s1: "t1", s2: "t2", s3: "t3", sb: "boss", "a/b": "t3" },
  };
  const methods = ["GET", "PUT", "POST", "DELETE"];
  const paths = [
    "/api/open-questions", "/api/topics/t1/open-questions", "/api/sessions/s1/open-questions", "/api/sessions/boss-session/open-questions", "/api/sessions/zz/open-questions",
    "/api/sessions/s1/open-questions/q1", "/api/sessions/s1/open-questions/q2", "/api/topics/t1/goal", "/api/topics/t3/goal", "/api/topics/boss/goal", "/api/topics/t1/goal/loop", "/api/topics/t3/goal/loop",
    "/api/sessions/s1/goal/steps", "/api/sessions/s3/goal/steps", "/api/sessions/sb/goal/steps", "/api/sessions/a%252Fb/goal", "/api/sessions/s1/goal", "/api/sessions/s2/goal", "/api/sessions/s3/goal", "/api/sessions/boss-session/goal",
    "/api/goals/g1/reopen", "/api/goals/gb/promote", "/api/goals/nope/promote", "/api/goals/g1/promote", "/api/goals/g1/steps", "/api/topics/%E0%A4%A/goal", "/api/other",
  ];
  const bodies = [null, {}, { content: " same ", createdBy: "agent", question: " q? ", state: "running", status: "achieved", steps: ["a", { content: 5, status: "done" }, null, { content: { x: 1 } }] }, { content: "other", steps: "no" }];
  for (const path of paths) for (const method of methods) for (const body of method === "GET" ? [null] : bodies) {
    calls = [];
    world = state;
    const req = new Request(`http://x${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    let result: unknown = null;
    try {
      const res = await router(req, new URL(req.url), path, method);
      if (res) result = [res.status, await res.json()];
    } catch (err) {
      result = { thrown: `URIError: ${(err as Error).message}` };
    }
    const got = await driver.ask("goals", { method, path, body, ...state });
    expect({ path, method, body, ...got }).toEqual({ path, method, body, result: json(result), calls: json(calls) });
  }
});

describe("backlog triage", () => {
  test("verdicts and a full round", async () => {
    const t = await import("../../server/services/backlog-triage");
    for (const answer of ["", "no json", "```json\n[{\"id\":\"a\",\"action\":\"todo\",\"reason\":5,\"proof\":\" card:x \"}]\n```", "[{\"id\":1},{\"id\":\"b\",\"action\":\"nope\"},null]", "][", "[1", `[{"id":"c","action":"ask","reason":"${"r".repeat(300)}","question":"q"}]`]) {
      expect(await driver.ask("verdicts", { answer })).toEqual(json(t.parseVerdicts(answer)));
    }
    const now = Date.parse("2026-12-20T20:00:00Z");
    const old = "2026-11-01T00:00:00.000Z";
    const fresh = "2026-12-19T00:00:00.000Z";
    const seed = (db: Database) => {
      for (const table of ["tasks", "task_comments", "board_settings", "backlog_triage_runs"]) db.run(`DELETE FROM ${table}`);
      db.run("INSERT INTO board_settings (project_id, backlog_triage, language) VALUES ('p', 1, NULL), ('q', 1, 'English'), ('off', 0, NULL)");
      const card = (id: string, project: string, status: string, created: string, extra: [string, string] | null = null) => {
        db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, description) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, project, `text ${id}`, status, created, created, id === "todo" ? "d\n\n  e" : null]);
        if (extra) db.run(`UPDATE tasks SET ${extra[0]} = ? WHERE id = ?`, [extra[1], id]);
      };
      card("todo", "p", "backlog", fresh);
      card("blocked", "p", "backlog", fresh, ["blocked_by_task_id", "open-card"]);
      card("open-card", "p", "todo", fresh);
      card("asks", "p", "backlog", fresh);
      card("mute", "p", "backlog", fresh);
      card("proved", "p", "backlog", fresh);
      card("unproved", "p", "backlog", old);
      card("parked", "p", "backlog", old);
      card("finished-1234", "p", "done", old);
      card("later", "p", "backlog", old, ["wake_at", fresh]);
      for (let i = 0; i < 11; i++) card(`many-${String(i).padStart(2, "0")}`, "q", "backlog", `2026-12-19T00:00:${String(i).padStart(2, "0")}.000Z`);
    };
    const { bun, rust } = pair(seed);
    const answers = [
      { id: "todo", action: "todo", reason: "" }, { id: "blocked", action: "todo", reason: "go" }, { id: "asks", action: "ask", reason: "r", question: "which?" },
      { id: "mute", action: "ask", reason: "" }, { id: "proved", action: "done", reason: "did", proof: "card:finished" }, { id: "unproved", action: "done", reason: "", proof: "commit:zzz" },
      { id: "parked", action: "stay", reason: "idea" }, { id: "ghost", action: "todo" }, { id: "many-00", action: "done", reason: "x", proof: "commit:abc1234" }, { id: "many-01", action: "stay", reason: "" },
    ];
    const script = { triage: [JSON.stringify(answers)], verify: ["yes indeed", "YES"] };
    const seen: unknown[] = [];
    const verify = [...script.verify];
    const result = await t.runBacklogTriage(bun, {
      update: (a: unknown) => void seen.push(["update", a]),
      addComment: (a: unknown) => void seen.push(["comment", a]),
      archive: (a: { taskId: string }) => void seen.push(["archive", a.taskId]),
    } as never, {
      now: () => now,
      ask: async (prompt, tier) => (seen.push(["ask", tier, prompt]), tier === "triage" ? script.triage[0]! : (verify.shift() ?? "YES")),
      commitOnMain: (_b, sha) => sha === "abc1234",
    });
    const got = await driver.ask("triage", { db: rust, now, ...script });
    expect(got.result).toEqual(json(result));
    expect(got.calls).toEqual(json(seen));
    const sql = "SELECT * FROM backlog_triage_runs ORDER BY board_id";
    expect(dump(rust, sql)).toEqual(dump(bun, sql));
    // Claimed slot: a second round does nothing on either side.
    expect((await driver.ask("triage", { db: rust, now, ...script })).result).toEqual({});
  });
});

describe("reasoning translation", () => {
  test.skipIf(process.platform === "win32")("through a fake helper, cached, and when the helper misbehaves", async () => {
    const { AppleReasoningTranslator } = await import("../../server/reasoning-translation/apple-adapter");
    const { ReasoningTranslationService, sqliteTranslationStore } = await import("../../server/reasoning-translation/service");
    const { APPLE_HELPER_SOURCE } = await import("../../server/reasoning-translation/apple-helper-source");
    expect(await driver.ask("helperSource", {})).toBe(APPLE_HELPER_SOURCE);
    const helper = join(root, "helper.js");
    writeFileSync(helper, `#!${process.execPath}
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (l) => { const r = JSON.parse(l); const out = (o) => console.log(JSON.stringify({ id: r.id, ...o }));
        console.log("garbage");
        if (r.op === "detect") out({ lang: r.text.includes("italiano") ? "it" : r.text.includes("unsure") ? "en" : "en-GB", confidence: r.text.includes("unsure") ? 0.2 : 0.9 });
        else if (r.op === "status") out({ status: r.to === "xx" ? "supported" : "installed" });
        else if (r.text.includes("die")) process.exit(1);
        else if (r.text.includes("fail")) out({ error: "no" });
        else out({ text: " IT(" + r.text + ") " });
      });`);
    chmodSync(helper, 0o755);
    const texts = [
      "short.", "This is a long enough reasoning block. It has sentences. It can fail here. And more after it.", "questo blocco e gia in italiano, abbastanza lungo davvero.",
      "unsure text that is long enough to be detected by it.", "This sentence makes the helper die right now ok. The next one comes back after it.", "This is a long enough reasoning block. It has sentences.",
    ];
    for (const target of ["it", "xx"]) {
      const { bun, rust } = pair(() => {});
      const translator = new AppleReasoningTranslator({ cacheDir: root, helperPath: helper });
      const service = new ReasoningTranslationService({ translator, store: sqliteTranslationStore(bun), resolveTarget: () => target });
      const results = [];
      for (const text of texts) results.push(await service.translateText(text));
      translator.stop();
      // The sentence splitter is shared's: the driver's fake cuts at full stops.
      const got = await driver.ask("translate", { db: rust, helper, texts, target });
      expect(got.map((r: any) => [r.available, r.target, r.sentences.length > 0])).toEqual(results.map((r) => [r.available, r.target, r.sentences.length > 0]));
      expect(got[1]).toEqual(json(results[1]));
      const sql = "SELECT source_hash, target_language, source_language, translated_text FROM reasoning_translations ORDER BY source_hash";
      expect(dump(rust, sql)).toEqual(dump(bun, sql));
    }
    const missing = await driver.ask("translate", { db: pair(() => {}).rust, helper: "/nope", texts: ["x"], target: "it" });
    expect(missing).toEqual([{ available: false, target: "it", sentences: [] }]);
  });
});

describe("relay", () => {
  test("switches", async () => {
    const { relaySwitches } = await import("../../server/services/mac-bridge-relay");
    const all = { TOPICS_MAC_BRIDGE: "1", TOPICS_MAC_BRIDGE_RELAY: "1", TOPICS_MAC_BRIDGE_RELAY_URL: " ws://x ", TOPICS_MAC_BRIDGE_RELAY_SECRET: "s" };
    for (const env of [{}, all, { ...all, TOPICS_MAC_BRIDGE: "0" }, { ...all, TOPICS_MAC_BRIDGE_RELAY_URL: " " }]) {
      expect(await driver.ask("relaySwitches", { env })).toEqual(relaySwitches(env));
    }
  });

  test("the reader's rules and limits", async () => {
    const { createRelayReader } = await import("../../server/services/mac-bridge-relay");
    const dir = join(root, "relay");
    mkdirSync(dir);
    writeFileSync(join(dir, "f.txt"), "0123456789");
    const file = join(dir, "f.txt");
    const read = (id: string, keyOf: string, path: unknown, extra = {}) => ({ id, keyOf, tool: "read_file", args: { path }, ...extra });
    const asks = [
      read("1", "a", file), { id: "2", key: "junk", tool: "read_file", args: {} }, { id: "3", key: "zz:1:2", tool: "read_file" }, { id: "4", key: "a:1", tool: "read_file", args: {} },
      { id: "5", key: "a:99999999:0", tool: "read_file", args: {} }, read("6", "done", file), { id: "7", keyOf: "a", tool: "write_file", args: {} }, read("8", "a", "/etc/hosts"),
      read("9", "a", join(dir, "none")), read("10", "a", dir), read("11", "a", 5), read("12", "a", file), read("13", "a", file), read("14", "a", file), read("15", "b", file, { endRun: "b" }), { id: 7 },
    ];
    for (const options of [{}, { maxFile: 4, maxBytes: 9, maxReqs: 8 }, { enabled: false }]) {
      const o = options as any;
      const seen: unknown[] = [];
      const reader = createRelayReader({
        cfg: { enabled: o.enabled ?? true, secret: Buffer.from("main-secret"), maxFileBytes: o.maxFile ?? 1000, root: dir } as never,
        cardInProgress: () => true, audit: (a) => void seen.push(a), now: () => 1000, maxBytesPerCard: o.maxBytes, maxRequestsPerCard: o.maxReqs,
      });
      const cards = ["a", "b", "done"];
      const got = await driver.ask("relay", { ...o, root: dir, now: 1000, cards, asks });
      const keys = Object.fromEntries(cards.map((c) => [c, reader.issueKey(c)]));
      // The nonce is random on the Bun side, so the key's signature differs: compare what each key does.
      const answers = asks.map((raw: any) => {
        if (raw.endRun) reader.endRun(raw.endRun);
        if (typeof raw.id !== "string") return null;
        const ask = { ...raw, key: raw.keyOf ? keys[raw.keyOf] : raw.key, args: raw.args ?? {} };
        return reader.answer(ask);
      });
      expect(got.result.answers).toEqual(json(answers));
      expect(got.calls).toEqual(json(seen));
    }
  });

  test("the outbound channel reaches a local relay with the secret in the header", async () => {
    let auth = "";
    let url = "";
    const answers: any[] = [];
    let opened = 0;
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req, s) {
        auth = req.headers.get("authorization") ?? "";
        url = req.url;
        return s.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          if (++opened === 1) return void ws.close();
          ws.send("not json");
          ws.send(JSON.stringify({ id: "1", key: "nope", tool: "read_file" }));
        },
        message(_ws, m) { answers.push(JSON.parse(String(m))); },
      },
    });
    const got = await driver.ask("relayConnect", { url: `ws://127.0.0.1:${server.port}/relay`, secret: "test-secret", forMs: 900, root: "/r" });
    server.stop(true);
    expect(auth).toBe("Bearer test-secret");
    expect(url).not.toContain("test-secret");
    expect(opened).toBeGreaterThanOrEqual(2);
    expect(answers).toEqual([{ id: "1", status: 401, body: "malformed key" }]);
    expect(got.result).toEqual({ id: "z", status: 503, body: "bridge off" });
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("WebRTC sidecar", () => {
  test("socket path", async () => {
    const { createHash } = await import("node:crypto");
    const md5 = (s: string) => `/tmp/topics-webrtc-${createHash("md5").update(s).digest("hex").slice(0, 8)}.sock`;
    expect(await driver.ask("socketPath", { env: {}, cwd: "/a", dataDir: null })).toBe(md5("/a"));
    expect(await driver.ask("socketPath", { env: {}, cwd: "/a", dataDir: "/d" })).toBe(md5("/a\0/d"));
    expect(await driver.ask("socketPath", { env: { TOPICS_WEBRTC_SOCKET: "/s" }, cwd: "/a" })).toBe("/s");
  });

  test("offer, ice, errors and disconnect against a local fake sidecar, as Bun sees them", async () => {
    const stamp = Math.floor(require("node:fs").statSync("/bin/true").mtimeMs);
    const run = async (side: "bun" | "rust") => {
      const sock = join(root, `rtc-${side}.sock`);
      const lines: any[] = [];
      let conn: net.Socket | null = null;
      const server = net.createServer((s) => {
        conn = s;
        s.write(`${JSON.stringify({ t: "ready", build: stamp })}\n`);
        require("node:readline").createInterface({ input: s }).on("line", (l: string) => {
          const m = JSON.parse(l);
          lines.push(m);
          if (m.t === "offer" && m.peer !== "slow") s.write(`junk\n${JSON.stringify({ t: "answer", peer: m.peer, sdp: "v=0" })}\n${JSON.stringify({ t: "ice", peer: m.peer, candidate: "c" })}\n`);
          if (m.t === "ice") s.write(`${JSON.stringify({ t: "error", peer: m.peer })}\n`);
        });
        s.on("error", () => {});
      });
      await new Promise<void>((done) => server.listen(sock, done));
      const events: unknown[] = [];
      let step: (what: string, peer: string, waitMs: number) => Promise<void>;
      if (side === "bun") {
        process.env.TOPICS_WEBRTC_BRIDGE_BIN = "/bin/true";
        process.env.TOPICS_WEBRTC_SOCKET = sock;
        const { createWebrtcBridge } = await import("../../server/webrtc-bridge");
        const bridge = createWebrtcBridge();
        delete process.env.TOPICS_WEBRTC_SOCKET;
        delete process.env.TOPICS_WEBRTC_BRIDGE_BIN;
        step = async (what, peer, waitMs) => {
          if (what === "offer") bridge.offer(peer, "target", "sdp", {
            onAnswer: (s) => events.push([peer, "answer", s]),
            onIce: (c, mid, i) => events.push([peer, "ice", c, mid, i]),
            onError: (m) => events.push([peer, "error", m]),
          });
          if (what === "ice") bridge.ice(peer, "cand", "0", 0);
          if (what === "close") bridge.close(peer);
          await Bun.sleep(waitMs);
        };
      } else {
        await driver.ask("webrtcNew", { bin: "/bin/true", sock });
        step = async (what, peer, waitMs) => void events.push(...(await driver.ask<unknown[]>("webrtcDo", { do: what, peer, target: "target", sdp: "sdp", candidate: "cand", waitMs })));
      }
      await Bun.sleep(100);
      await step("offer", "p1", 300);
      await step("ice", "p1", 300);
      await step("ice", "unknown", 100);
      await step("close", "p1", 200);
      await step("close", "p1", 100);
      await step("offer", "slow", 300);
      (conn as net.Socket | null)?.destroy();
      await step("noop", "", 300);
      server.close();
      return { events, lines };
    };
    const bun = await run("bun");
    const rust = await run("rust");
    await driver.ask("webrtcDo", { do: "shutdown", waitMs: 0 });
    expect(rust).toEqual(bun);
    expect(bun.events.length).toBeGreaterThan(3);
  }, 30_000);
});
