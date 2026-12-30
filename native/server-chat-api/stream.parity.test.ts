/**
 * @covers RUSTSRV-05
 * The streaming half of the chat turn: scripted provider events run through
 * `stream_driver`, and its trace of calls and SSE frames is held to the one Bun's
 * `chat-{stream-setup,handler,timers,finalize,failure}.ts` left with the same
 * fakes (`stream.parity.cases.json`).
 *
 * Run: bun test ./native/server-chat-api/stream.parity.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { recordedCases } from "../recorded";

const cases = recordedCases(import.meta.path, { cwd: process.cwd() });

async function rustRun(scenario: unknown) {
  const proc = Bun.spawn([join(import.meta.dir, "target/debug/stream_driver")], { stdin: new Blob([JSON.stringify(scenario)]), stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return JSON.parse(out);
}

const frames = (lines: string[]) => lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : l));

// ── scenarios ────────────────────────────────────────────────────────────────
const topic = { id: "topic-1", projectPath: "/work/p", autonomyLevel: "yolo" };
const input = (extra: object = {}) => ({ sessionKey: "topic:aaaa", topic, body: {}, provider: "anthropic", sentByPerson: true, idempotencyKey: "k1", ...extra });
const text = (t: string) => ({ ev: "text", text: t });
const tool = (id: string, name = "Bash", args: object = { command: "ls" }) => ({ ev: "toolStart", id, name, args });
const result = (id: string, r = "ok", isError = false) => ({ ev: "toolResultEvent", id, result: r, isError });
const advance = (ms: number) => ({ ev: "advance", ms });
const done = (message: unknown = null) => ({ ev: "done", message });
const tail = advance(5_000);

const scenarios: [string, any, any[], any?][] = [
  ["plain answer", {}, [text("Hello "), text("the the "), { ev: "thinking", text: "hmm" }, done({ usage: { prompt: 3, completion: 4 } }), tail]],
  ["fifteen deltas save once, localhost split", {}, [...Array.from({ length: 12 }, (_, i) => text(i === 3 ? "see local" : i === 4 ? "host:4000 now 😀 " : "x ")), { ev: "thinkingStart" }, { ev: "thinkingEnd" }, done(), tail]],
  ["empty reply says so", {}, [done(), tail]],
  ["empty reply of a wake is discarded", { discard: true }, [done(), tail], { woken: true, body: { wokenSource: "monitor" } }],
  ["final text the stream did not carry", {}, [text("Part. "), done({ text: "Final words", turnEnd: { end: "end_turn" } }), tail]],
  ["native result field", {}, [done({ result: "native end" }), tail]],
  ["cut by the output cap", {}, [text("half"), done({ turnEnd: { end: "max_tokens" } }), tail]],
  ["refusal carries its cause", {}, [done({ turnEnd: { end: "refusal" } }), tail]],
  ["error end on the done leg", {}, [text("x"), done({ turnEnd: { end: "error", cause: "api-unavailable" } }), tail]],
  ["provider error", {}, [text("a"), { ev: "error", error: "boom" }, tail]],
  ["provider error on an empty turn", {}, [{ ev: "error", error: "429 too many NOTE: switched" }, tail]],
  ["codex usage limit and fallback", {}, [{ ev: "error", error: "codex-limit spent" }, tail], { provider: "codex" }],
  ["claude usage limit, billing", {}, [{ ev: "error", error: "claude-limit 402 spent" }, tail], { provider: "claude-code", explicitProvider: "claude-code", topic: { ...topic, provider: "claude-code" } }],
  ["no fallback for a per-message provider", {}, [{ ev: "error", error: "spent" }, tail], { explicitProvider: "x", topic: { ...topic, provider: "y" } }],
  ["stopped by the person", { discard: true }, [{ ev: "aborted", message: null }, tail]],
  ["stopped by the person mid work", {}, [text("a"), tool("t1"), { ev: "aborted", message: { text: "a longer", usage: { prompt: 1, completion: 1 } } }, tail]],
  ["cut by a shutdown", {}, [text("a"), { ev: "aborted", message: { turnEnd: { end: "cancelled", cause: "server-shutdown" } } }, tail]],
  ["stop the machine wanted", {}, [tool("t1"), { ev: "aborted", message: { turnEnd: { end: "cancelled", cause: "land" } } }, tail]],
  ["outage cut", {}, [text("a"), { ev: "aborted", message: { turnEnd: { end: "error", cause: "outage" } } }, tail]],
  ["a callback after the end is ignored by finalize", {}, [text("a"), done(), done(), { ev: "error", error: "late" }, tail]],
  ["tool lifecycle", { toolPhases: false }, [text("do "), tool("t1"), { ev: "toolUpdate", id: "t1", partial: "li" }, { ev: "toolUsage", id: "t1", usage: { inputTokens: 5, outputTokens: 20 } }, result("t1"), tool("t2", "Read", {}), result("t2", "", true), text("done"), done(), tail], { overrideModel: "m" }],
  ["queued tools with phases", { toolPhases: true }, [tool("t1"), tool("t2"), advance(200_000), { ev: "toolExec", id: "t1" }, advance(200_000), result("t1"), { ev: "toolExec", id: "t2" }, result("t2"), done(), tail]],
  ["partial then whole arguments", {}, [{ ev: "toolStart", id: "t1", name: "Write" }, { ev: "toolArgs", id: "t1", args: { p: "a" }, partial: true }, { ev: "toolArgs", id: "t1", args: { p: "ab" } }, { ev: "toolArgs", id: "none", args: {} }, { ev: "toolExec", id: "none" }, result("t1"), done(), tail]],
  ["a tool with no result at the end is a success", {}, [tool("t1"), done(), tail]],
  ["cut turn leaves no successful tool", {}, [tool("t1"), { ev: "error", error: "x" }, tail]],
  ["interrupted asks are announced", { interrupted: [{ id: "t9", result: "r", error: "gone", endedAt: 5 }] }, [done(), tail]],
  ["a question opens and closes", {}, [tool("t1", "ask_user_question", {}), { ev: "ask", id: "t1", schema: { q: 1 } }, advance(90_000), result("t1", "yes"), done(), tail]],
  ["unattended turn refuses the panel", { unattended: true }, [tool("t1", "ask", {}), { ev: "ask", id: "t1", schema: {} }, result("t1", "no", true), done(), tail]],
  ["unattended but watched keeps the panel open", { unattended: true, chatOpen: true }, [tool("t1", "ask", {}), { ev: "ask", id: "t1", schema: {} }, result("t1", "refused", true), done(), tail]],
  ["woken turn marks the stream unattended", { wakeRow: true }, [done(), tail], { resumeAttempt: 1, body: { processExit: { processId: "p1" } } }],
  ["sub-agent snapshots", {}, [tool("t1", "Task", {}), { ev: "subAgent", id: "t1", snapshot: { subAgentType: "x", actions: [{ a: 1 }], finished: false } }, result("t1", "sub agent done"), text("Subagent spawned"), done(), tail]],
  ["sessions_spawn watches", {}, [tool("t1", "sessions_spawn", {}), result("t1"), done(), tail]],
  ["plan becomes goal steps", { goal: true }, [{ ev: "plan", steps: [{ s: 1 }] }, done(), tail]],
  ["plan without a goal", {}, [{ ev: "plan", steps: [] }, done(), tail]],
  ["plan approval is asked", {}, [tool("t1", "ExitPlanMode", {}), done(), tail], { topic: { ...topic, autonomyLevel: "ask", permissionPolicy: "ask" } }],
  ["live usage and context", { backfill: true, openCompaction: true }, [{ ev: "callUsage", usage: { inputTokens: 10, outputTokens: 30, model: "m" } }, { ev: "contextSize", tokens: 1000, model: "m", window: 5000 }, { ev: "contextSize", tokens: 1000 }, { ev: "callUsage", usage: { inputTokens: 1, outputTokens: 1 } }, done(), tail]],
  ["compaction and command answer leave nothing", { discard: true }, [{ ev: "compaction", marker: { trigger: "manual", preTokens: 900 } }, { ev: "command", answer: { command: "/x", text: "t", outcome: "ok" } }, done(), tail]],
  ["retry notice clears at the next event", {}, [{ ev: "retryEvent", info: { attempt: 1, maxAttempts: 3, delayMs: 100, reason: "overloaded" } }, text("back"), done(), tail]],
  ["browser tool run by the route", {}, [tool("t1", "browser_open", { url: "http://a" }), { ev: "browserDone", id: "t1", name: "browser_open", args: { url: "http://a" }, result: { url: "http://b" } }, done(), tail]],
  ["browser tool that resolves an error", {}, [tool("t1", "browser_open", { url: "http://a" }), { ev: "browserDone", id: "t1", name: "browser_open", args: { url: "http://a" }, result: { error: "closed" } }, done(), tail]],
  ["browser tool that throws", {}, [tool("t1", "browser_click", {}), { ev: "browserDone", id: "t1", name: "browser_click", args: {}, error: "nope" }, done(), tail]],
  ["control tool", {}, [tool("t1", "switch_topic", { id: "z" }), { ev: "controlDone", id: "t1", name: "switch_topic", result: "switched" }, tool("t2", "switch_topic", {}), { ev: "controlDone", id: "t2", name: "switch_topic", error: "no such" }, done(), tail]],
  ["background shell starts", { shell: { kind: "start", shellId: "s1", outputPath: "/o", command: "sleep 1" } }, [tool("t1"), result("t1"), done(), tail]],
  ["background shell output", { shell: { kind: "output", shellId: "s1", output: "o", exitCode: 0 } }, [tool("t1"), result("t1"), done(), tail]],
  ["background shell killed", { shell: { kind: "kill", shellId: "s1" } }, [tool("t1"), result("t1"), done(), tail]],
  ["slow then recovered", {}, [text("a"), advance(61_000), text("b"), done(), tail]],
  ["slow then done in the grace window", {}, [text("a"), advance(61_000), done(), tail]],
  ["grace expiry times the turn out", {}, [text("a"), advance(125_000), done(), tail]],
  ["grace expiry on an empty board turn", {}, [advance(125_000), tail], { dispatched: true }],
  ["grace extends while the process lives", { alive: true }, [advance(200_000), advance(31 * 60_000), done(), tail]],
  ["hard cap on a dead process", { toolPhases: false }, [tool("t1"), advance(31 * 60_000), tail]],
  ["tool suspends the soft timer", {}, [tool("t1"), advance(300_000), result("t1"), advance(61_000), done(), tail]],
  ["external abort", { deposited: { end: "cancelled", cause: "stale" } }, [text("a"), { ev: "externalAbort" }, done(), tail]],
  ["external abort with nothing deposited", {}, [{ ev: "externalAbort" }, tail]],
  ["reattach merges the adopted row", { reusedBody: true, row: { content: "old", thinking: null, toolCallsJson: "[1]", blocksJson: "[]" }, adopted: { t1: { startedAt: 11, endedAt: 22 } } }, [tool("t1"), result("t1"), done(), tail], { reattach: true }],
  ["reattach that opened its own row", { reusedBody: false, discard: true }, [done(), tail], { reattach: true }],
  ["checkpoint after the turn", {}, [done(), tail], { checkpoint: { projectPath: "/work/p", label: "l" }, resumeAttempt: 2 }],
  ["hook asks for one more turn", { chain: 1, background: { count: 1, kinds: ["shell"], tasks: { a: 1 } } }, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: true, continueWith: "again" }, goalBought: false }], { hooks: true, provider: "topics", sentEpoch: 1 }],
  ["a wait with nothing pinned asks for the pin", { askToPin: true }, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: true }, goalBought: false }], { hooks: true, provider: "topics" }],
  ["a channel chat's wait is not reconciled", { askToPin: true }, [text("a"), done(), tail], { topic: { ...topic, icon: "Discord" } }],
  ["hook failure writes a line",{}, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: false, reason: "stderr" }, goalBought: false }], { hooks: true, provider: "topics" }],
  ["no topic", {}, [text("a"), { ev: "thinking", text: "t" }, tool("t1"), result("t1"), done(), tail], { topic: null }],
  ["unbound topic is auto bound, global does not", {}, [text("a"), done(), tail], { topic: { id: "topic-2" }, checkpoint: null }],
  ["global orchestrator", {}, [tool("t1", "switch_topic", {}), text("localhost:3000"), done(), tail], { global: true, topic: { id: "topic-2" } }],
  ["the turn never started, row empty", {}, [{ ev: "failure", error: "no engine" }, tail]],
  ["the turn never started, row with work", { row: { content: "", thinking: null, toolCallsJson: null, blocksJson: "[{\"kind\":\"text\",\"text\":\"w\"}]" } }, [{ ev: "failure", error: "late" }, tail]],
  ["the turn never started, row not last, blocks unreadable", { lastRowId: "other", row: { content: "", blocksJson: "{", toolCallsJson: null } }, [{ ev: "failure", error: "e" }, tail]],
];

beforeAll(() => {
  const build = Bun.spawnSync(["cargo", "build", "--quiet", "--bin", "stream_driver"], { cwd: import.meta.dir, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("cargo build failed");
}, 600_000);

describe("stream half of a chat turn", () => {
  for (const [name, config, steps, extra] of scenarios) {
    test(name, async () => {
      const scenario = { cfg: { cwd: process.cwd(), ...config }, input: input(extra), steps };
      const rust = await rustRun(scenario);
      const want = cases.take<{ log: unknown[]; sse: unknown[] }>(name);
      expect(rust.log).toEqual(want.log);
      expect(frames(rust.sse)).toEqual(want.sse);
    });
  }
});
