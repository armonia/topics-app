/**
 * The muse group against `src/muse`: the same inputs to Bun's code and to the
 * Rust driver.
 *
 *   cargo build --release --manifest-path native/server-providers/Cargo.toml
 *   bun test ./native/server-providers/parity
 *
 * @covers RUSTSRV-01, MUSE-02, MUSE-03, MUSE-04, MUSE-05, MCPSRV-02, CCLI-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../../scripts/lib/db/db";
import { writeAgentToolsSettings } from "../../../server/lib/agent-tools-settings";
import { _resetMuseBinCache } from "../../../server/lib/muse-bin";
import { freshSessionPreamble } from "../../../server/providers/handoff";
import { isColdBootServer, resolveInheritedMcp } from "../../../server/providers/mcp-inheritance";
import { MuseProvider, buildSafeEnv, extractMuseTerminal, findStalledStep, museAuthPath, museHasStoredSession, museSessionLogExists, parseMuseOneShotJsonl, resolveMuseInvocation } from "../../../server/providers/muse";
import { buildMuseArgs, buildMuseSingleShotArgs } from "../../../server/providers/muse/args";
import { mergeMuseSettings, stageMuseConfig } from "../../../server/providers/muse/mcp-config";
import { museContextWindows, museDefaultModel, museModelInfo, readMuseConfiguredModel, readMuseModels } from "../../../server/providers/muse/models";
import type { StreamHandler } from "../../../server/providers/types";
import { bunAnswer, startDriver } from "./harness";

const root = realpathSync(mkdtempSync(join(tmpdir(), "muse-parity-")));
const driver = startDriver();
const ENV_KEYS = ["HOME", "PATH", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "MUSE_BIN", "MUSE_AUTH_PATH", "META_API_KEY", "MUSE_STEP_TIMEOUT_MS",
  "MUSE_STEP_CHECK_MS", "APP_DATA_DIR", "TOPICS_MCP_CONFIG_FILE", "TOPICS_SESSION_MCP_ALLOW", "TOPICS_SESSION_MCP_DENY",
  "TOPICS_SESSION_MCP_INHERIT_ALL", "TOPICS_SESSION_MCP_COLDBOOT_OK"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

/** Sets exactly these of the watched variables, on this side of the test. */
function withEnv<T>(env: Record<string, string>, run: () => T): T {
  const before = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>) => {
    for (const k of ENV_KEYS) {
      if (values[k] === undefined) delete process.env[k];
      else process.env[k] = values[k];
    }
  };
  set(env);
  try { return run(); } finally { set(before); }
}

beforeAll(() => { initDatabase(join(import.meta.dir, "../../.."), root); });
afterAll(() => {
  driver.stop();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetMuseBinCache();
  closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

async function same(op: string, input: unknown, run: () => unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...(await bunAnswer(run)) });
}

/** Both sides must fail; the words of a JavaScript TypeError are not compared. */
async function bothThrow(op: string, input: unknown, run: () => unknown) {
  expect({ input, bun: !!(await bunAnswer(run)).err, rust: !!(await driver.ask(op, input)).err }).toEqual({ input, bun: true, rust: true });
}

function folder(name: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(root, `${name}-`));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

describe("argv", () => {
  test("chat turns and one-shots", async () => {
    for (const model of [undefined, "", "muse-spark-1.3"]) {
      for (const approvalMode of [undefined, "auto", "full-access"]) {
        for (const reasoningEffort of [null, "low"]) {
          const opts = { sessionId: "sid", promptFile: "/tmp/p.md", model, approvalMode, reasoningEffort, workspace: model === "" ? "" : "/tmp/w" };
          await same("muse.buildArgs", opts, () => buildMuseArgs(opts));
          await same("muse.buildSingleShot", opts, () => buildMuseSingleShotArgs(opts));
        }
      }
    }
  });
});

const line = (payload_type: unknown, payload: unknown) => JSON.stringify({ payload_type, payload });

describe("wire", () => {
  test("one-shot answers", async () => {
    const usage = line("run.usage", { models: [{ input_tokens: 10, output_tokens: 3.5, cached_tokens: 40, model: "m" }] });
    const two = line("run.usage", { models: [{ input_tokens: 10, model: "a" }, { input_tokens: -1, output_tokens: "7" }, null, 3] });
    const cases = [
      "", "  plain answer\n", "\ufeff old CLI \n", "{broken\n", `{"no":"type"}\n`, line("", {}),
      [line("run.output.delta", { text: "a" }), "noise", line("run.output.delta", { text: "b" }), usage].join("\n"),
      [line("run.output.delta", { text: "a" }), line("run.terminal.completed", { terminal: "completed", text: " full " }), two].join("\r\n"),
      line("run.terminal.failed", { terminal: "failed", text: "", reason: "boom" }),
      line("run.terminal.failed", { reason: { kind: "x", n: 1e21 } }),
      line("run.terminal.cancelled", { reason: false }),
      line("run.terminal", "text"),
      line("run.usage", { models: "no" }),
      line("run.usage", { models: [] }),
      line("run.usage", { models: [[1]] }),
    ];
    for (const stdout of cases) await same("muse.parseOneShot", { stdout }, () => parseMuseOneShotJsonl(stdout));
  });

  test("the closing event", async () => {
    for (const payload of [{}, { terminal: "completed", text: "t", reason: null }, { terminal: "", text: 3, reason: ["a"] }, { terminal: 4, reason: 0 }]) {
      for (const type of ["run.terminal.completed", "run.terminal.", "run.other"]) {
        await same("muse.extractTerminal", { payload, type }, () => extractMuseTerminal(payload, type));
      }
    }
  });

  test("routing the events of a turn", async () => {
    const task = (type: string, id: string, event: Record<string, unknown>) => ({ payload_type: type, payload: { task_id: id, event: { task_id: id, ...event } } });
    const ev = (payload_type: unknown, payload: unknown) => ({ payload_type, payload });
    const result = (call_id: unknown, text: unknown, tool_name: unknown, outcome: unknown) => ev("tool.result", { call_id, text, correlation_facts: { tool_name, outcome } });
    const P = "task.lifecycle.";
    const tapes: unknown[][] = [
      [ev("run.output.delta", { text: "a" }), ev("run.output.delta", { text: "" }), ev("run.output.delta", { text: "b" }), ev("run.output.delta", {})],
      [ev("run.terminal.failed", { terminal: "failed", reason: "boom" }), ev("run.model.configured", { model_id: "muse" }), ev("run.model.configured", { model_id: 1 })],
      [task(`${P}proposed`, "t", { task_kind: "tool.read_file" }), task(`${P}side_effect_intent`, "t", { operation: "tool:read_file", idempotency_key: "tool:c" }),
        task(`${P}started`, "t", {}), task(`${P}started`, "t", {}), task(`${P}output`, "t", { chunk: "1\n" }), task(`${P}output`, "t", { chunk: "" }),
        task(`${P}output`, "t", { chunk: "2" }), task(`${P}completed`, "t", {}), task(`${P}failed`, "t", { reason: "late" }), result("c", "1\n2", "read_file", "success")],
      // The verdict closes a task still open, with its own text or the streamed one.
      [task(`${P}side_effect_intent`, "u", { operation: "tool:", idempotency_key: "tool:d" }), task(`${P}output`, "u", { chunk: "kept" }), result("d", "", "exec", "error"), result("d", "again", "exec", "success")],
      [result("lonely", "42", "read_file", "success"), result("lonely", "42", "read_file", "success"), result("x", null, "", undefined)],
      [task(`${P}proposed`, "f", { task_kind: "tool." }), task(`${P}failed`, "f", { reason: { code: 1 } }), task(`${P}proposed`, "g", { task_kind: "tool.w" }), task(`${P}completed`, "g", {})],
      [task(`${P}proposed`, "m", { task_kind: "model.x" }), task(`${P}started`, "m", {}), task(`${P}failed`, "never", {}), ev("task.lifecycle.proposed", { task_id: "n" }),
        ev("runtime.command.accepted", {}), ev("something.new", {}), { nope: true }, ev("run.output.delta", "text"), ev(3, {})],
    ];
    type State = { model?: string; terminal?: unknown; toolTasks: Map<string, unknown>; callToTask: Map<string, string>; aborted: boolean; startedAt: number };
    for (const events of tapes) {
      await same("muse.route", { events }, () => {
        const out: unknown[] = [];
        const surfaced: Array<string | null> = [];
        const handler = {
          onTextDelta: (text: string, fullText: string) => out.push({ type: "textDelta", text, fullText }),
          onToolStart: (toolCallId: string, name: string) => out.push({ type: "toolStart", toolCallId, name }),
          onToolUpdate: (toolCallId: string, partialResult: string) => out.push({ type: "toolUpdate", toolCallId, partialResult }),
          onToolResult: (toolCallId: string, r: string, isError: boolean) => out.push({ type: "toolResult", toolCallId, result: r, isError }),
        } as unknown as StreamHandler;
        const provider = new MuseProvider({ type: "muse" }) as unknown as {
          sessionState: Map<string, State>; routeMuseEvent: (k: string, e: unknown, h: StreamHandler, f: string) => string | null;
        };
        const state: State = { aborted: false, startedAt: 0, toolTasks: new Map(), callToTask: new Map() };
        provider.sessionState.set("s", state);
        let full = "";
        for (const event of events) {
          const text = provider.routeMuseEvent("s", event, handler, full);
          full += text ?? "";
          surfaced.push(text);
        }
        return { events: out, surfaced, terminal: state.terminal ?? null, model: state.model ?? null };
      });
    }
  });

  test("stalled steps and resume", async () => {
    const t = (name: string, started: boolean, closed: boolean, startedAt?: number) => ({ name, started, closed, ...(startedAt === undefined ? {} : { startedAt }) });
    const tasks = [t("a", false, false, 0), t("b", true, true, 0), t("c", true, false), t("d", true, false, 100), t("e", true, false, 0)];
    for (const [now, cap] of [[100, 50], [200, 50], [200, 200], [151, 50]]) {
      await same("muse.stalled", { tasks, now, cap }, () => findStalledStep(tasks, now!, cap!));
    }
    for (const storedSessionId of [null, "", "sid"]) {
      for (const logExists of [true, false]) await same("muse.resume", { storedSessionId, logExists }, () => resolveMuseInvocation({ storedSessionId, logExists }));
    }
  });
});

describe("files and environment", () => {
  test("session logs, login and the pruned environment", async () => {
    const data = folder("data");
    mkdirSync(join(data, "muse/sessions/.msp-view-v1/here"), { recursive: true });
    for (const env of [{ XDG_DATA_HOME: data }, { XDG_DATA_HOME: folder("empty") }, { HOME: data }]) {
      for (const sessionId of ["here", "gone", "/here", "../x"]) {
        await same("muse.logExists", { env, sessionId }, () => withEnv(env, () => museSessionLogExists(sessionId)));
      }
    }
    const auth = folder("auth", {
      "ok.json": JSON.stringify({ providers: { meta: { mechanism: "oauth" } } }),
      "none.json": JSON.stringify({ providers: {} }), "empty.json": JSON.stringify({ providers: { meta: { mechanism: "" } } }),
      "null.json": "null", "bad.json": "{",
    });
    for (const file of ["ok.json", "none.json", "empty.json", "null.json", "bad.json", "absent.json"]) {
      for (const env of [{}, { META_API_KEY: "k" }, { META_API_KEY: "" }]) {
        const authPath = join(auth, file);
        await same("muse.hasSession", { env, authPath }, () => withEnv(env, () => museHasStoredSession(authPath)));
      }
    }
    for (const env of [{ HOME: "/h" }, { MUSE_AUTH_PATH: "/a.json", HOME: "/h" }, { XDG_CONFIG_HOME: "/c", HOME: "/h" }]) {
      await same("muse.authPath", { env }, () => withEnv(env, () => museAuthPath()));
    }
    for (const env of [{ HOME: "/h", PATH: "/usr/bin::/bin" }, { HOME: "/h", PATH: "/h/bin:/usr/bin::" }, { HOME: "/h" }, { PATH: "/usr/bin" }]) {
      const full = { ...env, XDG_DATA_HOME: "/d", META_API_KEY: "" };
      // Bun reads the process: only the watched variables are compared.
      const mine = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).filter(([k]) => ENV_KEYS.includes(k)));
      expect(mine((await driver.ask("muse.safeEnv", { env: full })).ok as Record<string, string>)).toEqual(mine(withEnv(full, () => buildSafeEnv())));
    }
  });

  test("the model catalog", async () => {
    const rows = [
      { model_id: "muse-spark-1.3", display_label: "muse-spark-1.3", visibility: "visible", context_limit: 1007997, description: null, reasoning_effort_variants: [{ tier: "low" }, null, { tier: 3 }] },
      { model_id: "muse-spark-1.3-contributor", display_label: " Contributor ", visibility: "visible", is_default: true, context_limit: 0, description: "é".repeat(500), reasoning_effort_variants: [] },
      { model_id: "muse-spark-1.2", visibility: "visible", context_limit: 12.5, description: "old" },
      { model_id: "muse-image-1.0", visibility: "hidden" }, { model_id: "  ", visibility: "visible" }, { model_id: "muse-spark-1.3", visibility: "visible" },
      null, 4, [1], { model_id: "other", visibility: "visible", is_default: "yes" },
    ];
    const dirs = [
      folder("catalog", { "b.json": JSON.stringify({ rows }), "a.json": JSON.stringify({ rows: [rows[2]] }), "c.json": "broken", "d.json": "null", "e.json": `{"rows":null}`, "f.txt": JSON.stringify({ rows }) }),
      folder("catalog"), join(root, "absent"),
      folder("catalog", { "a.json": JSON.stringify({ rows: [rows[0]] }) }),
    ];
    for (const dir of dirs) {
      await same("muse.models", { dir }, () => readMuseModels(dir));
      await same("muse.modelInfo", { dir }, () => museModelInfo(readMuseModels(dir)));
      await same("muse.windows", { dir }, () => museContextWindows(readMuseModels(dir)));
      for (const configured of [null, "", "muse-spark-1.2", "ghost"]) {
        await same("muse.default", { dir, configured }, () => museDefaultModel(configured, readMuseModels(dir)));
      }
    }
    const settings = folder("settings", { "a.json": `{"model":" m "}`, "b.json": `{"model":" "}`, "c.json": `{"model":3}`, "d.json": "null", "e.json": "{" });
    for (const file of ["a.json", "b.json", "c.json", "d.json", "e.json", "none.json"]) {
      const path = join(settings, file);
      await same("muse.configured", { path }, () => readMuseConfiguredModel(path));
    }
  });

  test("the staged settings", async () => {
    const bridge = { transport: "stdio", command: "bun", args: ["x"] };
    const reals: unknown[] = [{}, { model: "m", mcpServers: { exa: { url: "u" }, topics: { command: "old" } }, z: 1 }, { mcpServers: "ab" }, { mcpServers: null }, { mcpServers: [1, 2] }, [1, 2], 5, "hi"];
    for (const real of reals) await same("muse.merge", { real, bridge }, () => mergeMuseSettings(real as Record<string, unknown>, bridge));
    await bothThrow("muse.merge", { real: null, bridge }, () => mergeMuseSettings(null as never, bridge));

    for (const text of [`{"model":"m","mcpServers":{"exa":{"url":"u"}}}`, "not json", "[1]", undefined]) {
      const dir = folder("real", text === undefined ? {} : { "settings.json": text, "auth.json": "{}" });
      if (text !== undefined) mkdirSync(join(dir, "skills"));
      await same("muse.stage", { dir, bridge }, () => {
        const { configHome, cleanup } = stageMuseConfig(bridge, dir);
        const inside = join(configHome, "muse");
        const out = {
          settings: readFileSync(join(inside, "settings.json"), "utf8"),
          mode: statSync(join(inside, "settings.json")).mode & 0o777,
          links: ["auth.json", "trust.json", "skills"].filter((n) => existsSync(join(inside, n)) && lstatSync(join(inside, n)).isSymbolicLink()),
        };
        cleanup();
        return out;
      });
    }
    const broken = folder("real", { "settings.json": "null" });
    await bothThrow("muse.stage", { dir: broken, bridge }, () => stageMuseConfig(bridge, broken));
  });
});

describe("MCP inheritance", () => {
  const servers = {
    ricerca: { type: "http", url: "https://example.com/mcp" }, topics: { command: "bun" }, "topics-board": { type: "http" },
    gateway: { type: "http" }, "chrome-devtools": { command: "node" }, parked: { command: "node" },
    npx: { type: "stdio", command: "/opt/x/npx", args: ["-y", "w"] }, npm: { command: "npm", args: ["exec", "--yes", "w"] },
    pinned: { command: "npx", args: ["w"] }, wrapped: { command: "pnpx", args: [["-y"]] }, node: { command: "node", args: ["-y"] }, "7": { command: "bunx", args: ["-y"] },
  };

  test("who is inherited and why the others are not", async () => {
    const appData = folder("appdata");
    const config = join(folder("mcp", {
      "a.json": JSON.stringify({ mcpServers: servers }), "null.json": "null", "bad.json": "{", "array.json": `{"mcpServers":[{"command":"x"}]}`, "none.json": "{}",
    }), "x").slice(0, -1);
    const envs: Array<Record<string, string>> = [
      {}, { TOPICS_SESSION_MCP_ALLOW: "npx, chrome-devtools,," }, { TOPICS_SESSION_MCP_DENY: "ricerca , node" },
      { TOPICS_SESSION_MCP_COLDBOOT_OK: "1" }, { TOPICS_SESSION_MCP_INHERIT_ALL: "1" },
    ];
    for (const [parked, gateway] of [[[], false], [["parked"], true]] as const) {
      withEnv({ APP_DATA_DIR: appData }, () => {
        writeAgentToolsSettings({ parkedMcp: [...parked] });
        writeFileSync(join(appData, "mcp-gateway.json"), JSON.stringify({ children: gateway ? [{ name: "c", url: "u" }] : [] }));
      });
      for (const file of ["a.json", "null.json", "bad.json", "array.json", "none.json", "absent.json"]) {
        for (const extra of envs) {
          const env = { ...extra, TOPICS_MCP_CONFIG_FILE: config + file, APP_DATA_DIR: appData };
          await same("muse.inherit", { env, parked, gateway }, () => withEnv(env, () => resolveInheritedMcp()));
        }
      }
      const home = folder("home", { ".claude.json": JSON.stringify({ mcpServers: { a: {} } }) });
      for (const env of [{ HOME: home, APP_DATA_DIR: appData }, { APP_DATA_DIR: appData }] as Array<Record<string, string>>) {
        await same("muse.inherit", { env, parked, gateway }, () => withEnv(env, () => resolveInheritedMcp()));
      }
    }
  });

  test("cold boot", async () => {
    for (const def of [null, "npx -y w", {}, { command: "npx" }, { command: "npx", args: "x" }, { type: "http", command: "npx", args: ["-y"] },
      { type: "", command: "npx", args: ["-y"] }, { command: "npm", args: ["-y"] }, { command: "", args: ["-y"] }, ...Object.values(servers)]) {
      await same("muse.coldBoot", { def }, () => isColdBootServer(def));
    }
    // A Bun defect, kept: a `command` that is not a string throws.
    await bothThrow("muse.coldBoot", { def: { command: 5 } }, () => isColdBootServer({ command: 5 }));
  });
});

type Turn = { message: string; history?: Array<{ role: "user" | "assistant"; content: string }>; abortOn?: string };

/** What a turn said, with the parts that differ by run replaced. */
function steady(events: unknown[], stored: string | null): { events: unknown[]; stored: string | null } {
  let text = JSON.stringify(events);
  if (stored) text = text.replaceAll(stored, "SID");
  return { events: JSON.parse(text.replace(/"durationMs":\d+/g, '"durationMs":0')), stored: stored ? "SID" : null };
}

describe("turns against a fake CLI", () => {
  const history = [{ role: "user" as const, content: "earlier turn" }, { role: "assistant" as const, content: "earlier reply" }];
  let bin = "";
  let env: Record<string, string> = {};
  let n = 0;

  beforeAll(() => {
    bin = join(root, "fake-muse");
    writeFileSync(bin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(import.meta.dir, "../../../server/providers/muse/fake-muse.fixture.ts")}" "$@"\n`);
    chmodSync(bin, 0o755);
    env = { PATH: process.env.PATH!, HOME: root, XDG_DATA_HOME: join(root, "xdg"), XDG_CONFIG_HOME: join(root, "cfg") };
  });

  async function bunTurns(key: string, stored: string | null, turns: Turn[], extra: Record<string, string>, cli: string, lingerMs: number) {
    const previous = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env, extra, { MUSE_BIN: cli });
    _resetMuseBinCache();
    const now = new Date().toISOString();
    const db = getDatabase();
    db.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, 'T', ?, ?, ?, ?)").run(key, key, key, now, now);
    if (stored) db.prepare("INSERT INTO muse_sessions (session_key, muse_session_id, created_at, updated_at) VALUES (?, ?, ?, ?)").run(key, stored, now, now);
    const provider = new MuseProvider({ type: "muse", defaultWorkspace: root });
    provider.start();
    const out: unknown[] = [];
    try {
      for (const turn of turns) {
        const events: unknown[] = [];
        let end!: () => void;
        const ended = new Promise<void>((resolve) => { end = resolve; });
        const push = (e: unknown, last = false) => { events.push(JSON.parse(JSON.stringify(e))); if (last) end(); };
        const handler: StreamHandler = {
          onTextDelta: (text, fullText) => {
            push({ type: "textDelta", text, fullText });
            if (turn.abortOn && text.includes(turn.abortOn)) void provider.abort(key);
          },
          onToolStart: (toolCallId, name) => push({ type: "toolStart", toolCallId, name }),
          onToolUpdate: (toolCallId, partialResult) => push({ type: "toolUpdate", toolCallId, partialResult }),
          onToolResult: (toolCallId, result, isError) => push({ type: "toolResult", toolCallId, result, isError }),
          onDone: (message) => push({ type: "done", message }, true),
          onAborted: (message) => push({ type: "aborted", message }, true),
          onError: (error) => push({ type: "error", error }, true),
        };
        await provider.sendChat(key, turn.message, handler, { history: turn.history });
        await ended;
        await Bun.sleep(lingerMs);
        const row = db.prepare("SELECT muse_session_id AS id FROM muse_sessions WHERE session_key = ?").get(key) as { id: string } | null;
        out.push({ ...steady(events, row?.id ?? null), owns: provider.ownsSession(key) });
      }
    } finally {
      await provider.stop();
      for (const k of ENV_KEYS) {
        if (previous[k] === undefined) delete process.env[k];
        else process.env[k] = previous[k];
      }
    }
    return out;
  }

  async function sameTurns(turns: Turn[], opts: { stored?: string; extra?: Record<string, string>; cli?: string; lingerMs?: number } = {}) {
    const key = `topic:muse-parity-${++n}`;
    const cli = opts.cli ?? bin;
    const lingerMs = opts.lingerMs ?? 0;
    const bun = await bunTurns(key, opts.stored ?? null, turns, opts.extra ?? {}, cli, lingerMs);
    const withHistory = turns.find((t) => t.history)?.history ?? [];
    const answer = await driver.ask("muse.turns", {
      bin: cli, sessionKey: key, workspace: root, stored: opts.stored ?? null, turns, lingerMs,
      env: { ...env, ...opts.extra }, preamble: freshSessionPreamble(`${key}-none`, withHistory),
    });
    expect(answer.err).toBeUndefined();
    const rust = (answer.ok as Array<{ events: unknown[]; stored: string | null; owns: boolean }>).map((t) => ({ ...steady(t.events, t.stored), owns: t.owns }));
    expect(rust).toEqual(bun as never);
    return rust;
  }

  test("a fresh turn with tools, then its resume", async () => {
    const [first, second] = await sameTurns([{ message: "hello TOOL", history }, { message: "second MCP", history }]);
    expect(JSON.stringify(first!.events)).toContain("history=yes");
    expect(JSON.stringify(second!.events)).toContain("history=no");
  }, 30000);

  test("an orphaned id starts fresh", async () => {
    await sameTurns([{ message: "after prune", history }], { stored: "orphan-sid" });
  }, 30000);

  test("a resume that dies retries once, fresh", async () => {
    // Its log is there, so only the failure of the turn makes it fresh.
    const data = folder("resume");
    mkdirSync(join(data, "muse/sessions/.msp-view-v1/dead-sid"), { recursive: true });
    const [turn] = await sameTurns([{ message: "boom CRASH" }], { stored: "dead-sid", lingerMs: 700, extra: { XDG_DATA_HOME: data } });
    expect(turn!.events).toEqual([{ type: "error", error: "Muse exited with code 3" }]);
  }, 30000);

  test("a CLI that cannot be spawned reports twice, as Bun does", async () => {
    const path = join(root, "not-executable");
    writeFileSync(path, "x");
    const [turn] = await sameTurns([{ message: "hi" }], { cli: path, lingerMs: 700 });
    expect(turn!.events).toHaveLength(2);
  }, 30000);

  test("failures", async () => {
    await sameTurns([{ message: "boom CRASH" }]);
    await sameTurns([{ message: "doom FAIL" }]);
    await sameTurns([{ message: "quiet NOTERMINAL" }]);
  }, 30000);

  test("a Stop", async () => {
    await sameTurns([{ message: "take long SLOW", abortOn: "slow:started" }]);
  }, 30000);

  test("a stalled step is reported once", async () => {
    await sameTurns([{ message: "hello" }, { message: "go STUCKTOOL" }], { extra: { MUSE_STEP_TIMEOUT_MS: "200", MUSE_STEP_CHECK_MS: "50" }, lingerMs: 700 });
  }, 30000);

  test("one-shot completions", async () => {
    const cli = (name: string, body: string) => {
      const path = join(root, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const messages = [{ role: "system", content: "s" }, { role: "assistant", content: "a" }, { role: "user", content: "u" }];
    const cases = [
      // Answers with its argv (without the temporary path) and the prompt it read.
      [cli("one-echo", `for a; do last="$a"; done; echo "$1 $2 $3 $4 $5"; cat "$last"`), undefined],
      [cli("one-fail", "echo nope >&2; exit 7"), undefined],
      [cli("one-slow", "sleep 5"), 200],
    ] as const;
    for (const [path, timeoutMs] of cases) {
      const before = process.env.MUSE_BIN;
      process.env.MUSE_BIN = path;
      _resetMuseBinCache();
      const bun = await new MuseProvider({ type: "muse", defaultWorkspace: root }).complete(messages as never, { timeoutMs })
        .then((v) => ({ ok: JSON.parse(JSON.stringify(v)) }), (e: Error) => ({ err: e.message }));
      if (before === undefined) delete process.env.MUSE_BIN;
      else process.env.MUSE_BIN = before;
      // `high` is what Bun's effort resolver answers with no override.
      const rust = await driver.ask("muse.complete", { bin: path, env, messages, timeoutMs, effort: "high" });
      expect(rust).toEqual(bun as never);
    }
    _resetMuseBinCache();
  }, 30000);
});
