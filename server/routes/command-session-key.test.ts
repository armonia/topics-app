/**
 * A command an agent runs knows the chat it belongs to: `TOPICS_SESSION_KEY`.
 *
 * It is what lets a tool the agent starts (`delegate`, a script) hand work
 * back to THIS chat on the engine (`POST /api/sessions/:key/agents/spawn`)
 * instead of reaching for a CLI of its own. On 05/12/2026 a chat ran 48
 * judgements through `claude -p`, eight at a time, outside the engine's memory
 * and quota gates: the Mac went to load 24 and Topics stopped answering.
 *
 * @covers SUBAGENT-31
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const STATE = mkdtempSync(join(tmpdir(), "topics-sk-state-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = STATE;
const { executeTool } = await import("../providers/native/tools");
const { startCommandProcess } = await import("./processes-commands");
const { runningScripts } = await import("./processes-state");
const { commandSessionEnv } = await import("../lib/command-session-env");
const { insertSubagent } = await import("../lib/subagent-store");
const { hasCommandShell } = await import("../lib/command-process");
const PROJECT = realpathSync(mkdtempSync(join(tmpdir(), "topics-sk-project-")));
afterAll(() => {
  runningScripts.clear();
  rmSync(PROJECT, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  rmSync(STATE, { recursive: true, force: true });
});

const ECHO = 'printf "%s" "${TOPICS_SESSION_KEY:-none}"';

describe("the native bash tool", () => {
  test("a chat's command carries its session key", async () => {
    const out = await executeTool("bash", { command: ECHO }, { workspace: PROJECT, sessionKey: "topic:abc123" } as never);
    expect(out.content).toContain("topic:abc123");
  });

  test("a command with no chat carries none", async () => {
    const out = await executeTool("bash", { command: ECHO }, { workspace: PROJECT } as never);
    expect(out.content).toContain("none");
  });
});

describe.skipIf(!hasCommandShell())("run_command", () => {
  test("the process it starts carries its chat's session key", async () => {
    const file = join(PROJECT, "sk.txt");
    const db = { query: () => ({ get: () => null, all: () => [] }), prepare: () => ({ get: () => null, all: () => [] }) } as never;
    const started = startCommandProcess({
      projectPath: PROJECT, cwd: PROJECT, command: `${ECHO} > ${JSON.stringify(file)}`,
      sessionKey: "topic:def456", topicId: "def456", wake: false, db,
    });
    expect(started).not.toBeNull();
    for (let i = 0; i < 100 && !(existsSync(file) && readFileSync(file, "utf8")); i++) await Bun.sleep(50);
    expect(readFileSync(file, "utf8")).toBe("topic:def456");
  });
});

// A tool that refuses something to a chat must recognise its sub-agents: the
// child's own key does not say who started it (channel retrospectives, 23/12).
describe("a sub-agent's command", () => {
  const row = (id: string, session: string, parent: string) => insertSubagent(db as never, { id, parentSessionKey: parent, name: id, model: null, agentType: null, effort: null, promptSnippet: null, cwd: PROJECT, branch: null, claudeSessionId: null, createdAt: "2026-12-23T12:00:00.000Z", runtime: "topics", sessionKey: session });
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT NOT NULL, name TEXT NOT NULL, model TEXT, agent_type TEXT, effort TEXT,
    prompt_snippet TEXT, cwd TEXT NOT NULL, branch TEXT, claude_session_id TEXT, state TEXT NOT NULL DEFAULT 'running', turns_reported INTEGER NOT NULL DEFAULT 0,
    reported_at TEXT, pending_results TEXT, created_at TEXT NOT NULL, ended_at TEXT, runtime TEXT NOT NULL DEFAULT 'claude-code', session_key TEXT, tools TEXT,
    runtime_reason TEXT, engaged_at TEXT, remote_machine_id TEXT, remote_run_id TEXT, adopted_at TEXT, adopted_by TEXT)`);
  row("c1", "topic:child", "topic:person");
  row("c2", "topic:grandchild", "topic:child");

  test("carries every chat above it, nearest first", () => {
    expect(commandSessionEnv("topic:grandchild", db as never)).toEqual({
      TOPICS_SESSION_KEY: "topic:grandchild", TOPICS_PARENT_SESSION_KEYS: "topic:child,topic:person",
    });
  });

  test("a person's chat carries only its own", () => {
    expect(commandSessionEnv("topic:person", db as never)).toEqual({ TOPICS_SESSION_KEY: "topic:person" });
  });

  test.skipIf(!hasCommandShell())("run_command hands them to the process", async () => {
    const file = join(PROJECT, "above.txt");
    startCommandProcess({
      projectPath: PROJECT, cwd: PROJECT, command: `printf "%s" "$TOPICS_PARENT_SESSION_KEYS" > ${JSON.stringify(file)}`,
      sessionKey: "topic:child", topicId: "child", wake: true, db: db as never,
    });
    for (let i = 0; i < 100 && !(existsSync(file) && readFileSync(file, "utf8")); i++) await Bun.sleep(50);
    expect(readFileSync(file, "utf8")).toBe("topic:person");
  });
});
