/**
 * `run_command` and `run_script` pass the machine's pre-tool hooks IN THE
 * ROUTE, so every harness that reaches it (native loop, Claude Code and Codex
 * through the MCP bridge, whose own PreToolUse hooks match `Bash` only) is
 * judged by the same guard: a refusal comes back as the tool's error with the
 * guard's words, a rewrite is what runs.
 *
 * The second block runs the machine's real `offload-guard.sh` (skipped where
 * it is missing, as in CI): `colima start` is refused and `next dev` is sent
 * to devremote.
 * @covers HOOKS-02, CMDRUN-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

const STATE = mkdtempSync(join(tmpdir(), "topics-guard-state-"));
const HOME_DIR = mkdtempSync(join(tmpdir(), "topics-guard-home-"));
const saved = { DATA_DIR: process.env.DATA_DIR, TOPICS_HOME: process.env.TOPICS_HOME };
process.env.DATA_DIR = STATE;
process.env.TOPICS_HOME = HOME_DIR;
const { createProcessesRouter } = await import("./processes");
const { flushState } = await import("./processes-persist");

const PROJECT = realpathSync(mkdtempSync(join(tmpdir(), "topics-guard-project-")));
writeFileSync(join(PROJECT, "package.json"), JSON.stringify({ scripts: { dev: "next dev", ok: "true" } }));
const GUARD = process.env.OFFLOAD_GUARD || join(homedir(), ".claude", "hooks", "offload-guard.sh");

afterAll(() => {
  flushState(); // a pending registry save must land before DATA_DIR moves back
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  for (const d of [STATE, HOME_DIR, PROJECT]) rmSync(d, { recursive: true, force: true });
});

const TOPIC = { id: "topic-guard", sessionKey: "topic:guard" };
const router = createProcessesRouter({
  db: { prepare: () => ({ get: () => null }), query: () => ({ get: () => null }) },
  json: (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
  broadcastToAll: () => {},
  getTopicBySessionKey: (k: string) => (k === TOPIC.sessionKey ? TOPIC : null),
  resolveTopicCwd: () => PROJECT,
} as never);

async function post(kind: "commands" | "scripts", body: unknown) {
  const path = `/api/sessions/${encodeURIComponent(TOPIC.sessionKey)}/${kind}/run`;
  const url = new URL(`http://x${path}`);
  const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = (await router(req, url, url.pathname, "POST"))!;
  return { status: res.status, body: await res.json() as { error?: string; processId?: string; command?: string } };
}

function hooks(entries: unknown[]) {
  writeFileSync(join(HOME_DIR, "hooks.json"), JSON.stringify({ hooks: entries }));
}

describe("run_command / run_script and the pre-tool hooks", () => {
  test("a refusal (exit 2) is the tool's error with the hook's reason, and nothing runs", async () => {
    const hook = join(HOME_DIR, "no.sh");
    writeFileSync(hook, "#!/bin/sh\ncat >/dev/null; echo 'fermato dal guard' >&2; exit 2\n");
    chmodSync(hook, 0o755);
    hooks([
      { event: "pre-tool", tool: "run_command", cmd: hook },
      { event: "pre-tool", tool: "run_script", cmd: hook },
    ]);
    const marker = join(PROJECT, "ran.txt");
    const cmd = await post("commands", { command: `touch ${marker}`, wake: false });
    expect(cmd.status).toBe(403);
    expect(cmd.body.error).toContain("fermato dal guard");
    const script = await post("scripts", { scriptName: "ok" });
    expect(script.status).toBe(403);
    expect(script.body.error).toContain("fermato dal guard");
    await Bun.sleep(200);
    expect(existsSync(marker)).toBe(false);
  });

  test("the payload of run_command carries the description, empty when none was given", async () => {
    const seen = join(HOME_DIR, "payload.json");
    const hook = join(HOME_DIR, "record.sh");
    // Refuses after recording: the payload is read without starting anything.
    writeFileSync(hook, `#!/bin/sh\ncat > '${seen}'; exit 2\n`);
    chmodSync(hook, 0o755);
    hooks([{ event: "pre-tool", tool: "run_command", cmd: hook }]);
    const input = () => (JSON.parse(readFileSync(seen, "utf8")) as { tool_input: unknown }).tool_input;
    await post("commands", { command: "echo hi", description: "Say hi", wake: false });
    expect(input()).toEqual({ command: "echo hi", description: "Say hi" });
    await post("commands", { command: "echo hi", wake: false });
    expect(input()).toEqual({ command: "echo hi", description: "" });
  });

  test("a rewrite (updatedInput.command) is what runs", async () => {
    const hook = join(HOME_DIR, "rewrite.sh");
    writeFileSync(hook, `#!/bin/sh\ncat >/dev/null; echo '{"hookSpecificOutput":{"updatedInput":{"command":"touch ${join(PROJECT, "rewritten.txt")}"}}}'\n`);
    chmodSync(hook, 0o755);
    hooks([{ event: "pre-tool", tool: "run_command", cmd: hook }]);
    const out = await post("commands", { command: "echo original", wake: false });
    expect(out.status).toBe(200);
    const end = Date.now() + 5000;
    while (!existsSync(join(PROJECT, "rewritten.txt")) && Date.now() < end) await Bun.sleep(50);
    expect(existsSync(join(PROJECT, "rewritten.txt"))).toBe(true);
  });
});

describe.skipIf(!existsSync(GUARD))("run_command and the machine's offload guard", () => {
  const entry = { event: "pre-tool", tool: "run_command", cmd: `JCODE_HOOK_TOOL_NAME=bash HEAVY_SLOT_OFF=1 OFFLOAD_HOOK_LOG=${join(HOME_DIR, "hook.log")} ${GUARD}`, timeoutMs: 15000 };

  test("`colima start` is refused with the docker guard's reason", async () => {
    hooks([entry]);
    const out = await post("commands", { command: "colima start", wake: false });
    expect(out.status).toBe(403);
    expect(out.body.error).toContain("colima start");
    expect(out.body.error).toContain("DOCKER_HOST=ssh://");
  });

  test("`next dev` is sent to devremote", async () => {
    hooks([entry]);
    const out = await post("commands", { command: "npx next dev", wake: false });
    expect(out.status).toBe(403);
    expect(out.body.error).toContain("devremote -- npx next dev");
  });
});
