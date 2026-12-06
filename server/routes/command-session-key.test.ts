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
