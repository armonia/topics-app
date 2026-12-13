/**
 * HEAVY COMMANDS OF A NATIVE TURN LEAVE THE MAC WHEN IT IS LOADED.
 *
 * The decision is not here: it lives in one place, the machine's offload
 * guard (`~/.claude/hooks/offload-guard.sh`, the same one jcode and Claude Code
 * call), wired in through the user's `hooks.json` exactly as the turn host
 * wires it (`defaultLifecycleHooks()` reads `$TOPICS_HOME/hooks.json`). This
 * test runs the real guard with the Mac's load faked over the threshold
 * (`OFFLOAD_CARICO_BIN`) and proves that the native `bash` never runs a suite
 * or a long computation locally, while a light command still runs.
 *
 * The guard is a file of this machine, not of the repository: where it is
 * missing (CI) the test is skipped rather than testing a copy of the rule.
 * @covers HOOKS-02
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { runAgentTurn, type AgentMessage } from "./agent-loop";
import type { StreamHandler } from "../types";
import type { RetryPolicy } from "./retry";
import { createLifecycleHooks } from "../../services/lifecycle-hooks";

const GUARD = process.env.OFFLOAD_GUARD || join(homedir(), ".claude", "hooks", "offload-guard.sh");
const HAVE_GUARD = existsSync(GUARD);
const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
const FAST: RetryPolicy = { maxAttempts: 2, baseMs: 1, capMs: 2, jitter: () => 1 };
const MARKER = "ran-on-the-mac.txt";

let homeDir: string;
let scratch: string;
let ws: string;

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

function toolRound(name: string, input: Record<string, unknown>): string {
  return sse([
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
  ]);
}

const lastRound = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fatto" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
]);

async function runBash(input: Record<string, unknown>): Promise<{ result: string; isError: boolean | undefined }> {
  const answers = [toolRound("bash", input), lastRound];
  let n = 0;
  globalThis.fetch = (async () => new Response(answers[Math.min(n++, 1)]!, { status: 200 })) as unknown as typeof fetch;
  const results: Array<[string, boolean | undefined]> = [];
  const handler: StreamHandler = {
    onTextDelta: () => {}, onToolStart: () => {}, onDone: () => {}, onError: () => {}, onAborted: () => {},
    onToolResult: (_id, result, isError) => { results.push([result, isError]); },
  };
  const history: AgentMessage[] = [{ role: "user", content: "lancia" }];
  await runAgentTurn({
    model: "claude-haiku-4-5-20251001", history, toolContext: { workspace: ws },
    autonomy: "auto-apply", retryPolicy: FAST,
    hooks: createLifecycleHooks({ file: () => join(scratch, "hooks.json") }), sessionId: "s",
  }, handler);
  return { result: results[0]![0], isError: results[0]![1] };
}

describe.skipIf(!HAVE_GUARD)("native bash and the offload guard, Mac over threshold", () => {
  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "native-offload-home-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(join(homeDir, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
    scratch = mkdtempSync(join(tmpdir(), "native-offload-"));
    const fake = join(scratch, "mac-carico");
    writeFileSync(fake, "#!/bin/sh\necho 'load=5.00 lvl=90 carico sopra 1.0'\n");
    chmodSync(fake, 0o755);
    // The same entry as the machine's hooks.json, with the load faked and a private log.
    const env = `JCODE_HOOK_TOOL_NAME=bash OFFLOAD_CARICO_BIN=${fake} OFFLOAD_HOOK_LOG=${join(scratch, "hook.log")} HEAVY_SLOT_OFF=1`;
    writeFileSync(join(scratch, "hooks.json"), JSON.stringify({ hooks: [
      { event: "pre-tool", tool: "bash", cmd: `${env} ${GUARD}`, timeoutMs: 15000 },
    ] }));
    process.env.HOME = homeDir;
  });
  beforeEach(() => { ws = mkdtempSync(join(tmpdir(), "native-offload-ws-")); });
  afterAll(() => {
    globalThis.fetch = realFetch;
    if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
    for (const d of [homeDir, scratch]) rmSync(d, { recursive: true, force: true });
  });

  test("`bun test` does not run here, and the refusal says to use offload", async () => {
    const out = await runBash({ command: `touch ${MARKER} && bun test` });
    expect(out.isError).toBe(true);
    expect(out.result).toContain("offload");
    expect(existsSync(join(ws, MARKER))).toBe(false);
  });

  test("a long computation (an interpreter with a 10-minute timeout) does not run here", async () => {
    const out = await runBash({ command: `touch ${MARKER} && bun runspec.ts`, timeout: 600_000 });
    expect(out.isError).toBe(true);
    expect(out.result).toContain("offload");
    expect(existsSync(join(ws, MARKER))).toBe(false);
  });

  test("a light command still runs on the Mac", async () => {
    const out = await runBash({ command: `touch ${MARKER} && echo ok` });
    expect(out.isError).toBeFalsy();
    expect(existsSync(join(ws, MARKER))).toBe(true);
  });
});
