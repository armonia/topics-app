/**
 * CONTRACT of the turn host's pool protocol (card 735db2e7).
 *
 * Runs on the release build of `native/turn-host` (`cargo build --release`
 * there, or `scripts/ensure-turn-host.sh`); `TOPICS_TURN_HOST_CMD` (a JSON
 * array) names another binary. A case that needs no network runs with no
 * credential in an empty HOME, so the host answers `error` then `end`.
 *
 * @covers CCLI-04
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { events, startHost, startSingle } from "./turn-host-harness";
import { startFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, realpathSync, statSync, mkdirSync, unlinkSync, symlinkSync } from "node:fs";
import { contextWindowFor } from "../../../shared/context-window";
import { compact, compactionThresholds, estimateChars, charsPerTokenFrom, estimateImageTokensTotal, COMPACT_AT, COMPACT_TO } from "./compaction";
import type { AgentMessage } from "./agent-loop";
import { CODING_TOOLS, executeTool } from "./tools";
import { extractPartialToolArgs } from "../partial-tool-input";
import { delegationNudgeText } from "../../lib/delegation-policy";
import { topicsToolNames, topicsToolSpecs } from "./topics-tools";
import { createMcpRouter } from "../../routes/mcp";
import { withDeferredMcp } from "./tool-deferral";
import { applyPromptCache } from "../prompt-cache";
import { spiegaErrore } from "./long-window";
import { splitHeldLine } from "../../../shared/held-command";
import { tmpdir } from "node:os";
import { join } from "node:path";

function spec(key: string): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-4-5",
    history: [{ role: "user", content: "hi" }], tools: [], mcpTools: [],
    workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" },
  });
}

describe("turn host pool protocol", () => {
  test("a turn answers start first, end last, then the exit frame, every line tagged with its id", async () => {
    const h = startHost();
    h.send(`t1\t${spec("topic:contract01")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const out = h.of("t1");
    const ev = events(out);
    expect(ev[0]!.e).toBe("start");
    expect(ev[0]!.v).toBe(1);
    expect(typeof ev[0]!.pid).toBe("number");
    expect(ev[0]!.model).toBe("claude-sonnet-4-5");
    expect(ev.at(-1)!.e).toBe("end");
    expect(out.at(-1)).toBe("\x01exit 0");
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("end carries the conversation back whole", async () => {
    const h = startHost();
    h.send(`t1\t${spec("topic:contract02")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const end = events(h.of("t1")).at(-1)!;
    expect(end.history).toEqual([{ role: "user", content: "hi" }]);
    expect((end.warm as { model: string }).model).toBe("claude-sonnet-4-5");
    h.close();
    await h.child.exited;
  }, 40_000);

  test("two turns in one process do not mix their lines", async () => {
    const h = startHost();
    h.send(`a\t${spec("topic:contract0a")}`);
    h.send(`b\t${spec("topic:contract0b")}`);
    await h.until(() => h.of("a").includes("\x01exit 0") && h.of("b").includes("\x01exit 0"));
    for (const id of ["a", "b"]) {
      const ev = events(h.of(id));
      expect(ev[0]!.e).toBe("start");
      expect(ev.at(-1)!.e).toBe("end");
    }
    h.close();
    await h.child.exited;
  }, 40_000);

  test("lines that are untagged or not JSON are dropped and the host keeps serving", async () => {
    const h = startHost();
    h.send("no tag at all");
    h.send("x\t{not json");
    h.send(`t1\t${spec("topic:contract03")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("a spec that cannot be read still ends its turn: error, end with no history, exit; the host goes on", async () => {
    const h = startHost();
    h.send("x\t{not json");
    await h.until(() => h.of("x").includes("\x01exit 0"));
    const ev = events(h.of("x"));
    expect(ev.map((e) => e.e)).toEqual(["error", "end"]);
    expect(String(ev[0]!.msg)).toStartWith("turn host failed: unreadable spec: ");
    // No history: the server keeps its own.
    expect(ev[1]).toEqual({ e: "end" });
    h.send(`t1\t${spec("topic:contract03b")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("a kill frame for an id the host does not serve is ignored", async () => {
    const h = startHost();
    h.send("ghost\t\x01kill");
    h.send(`t1\t${spec("topic:contract04")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    expect(h.of("ghost")).toEqual([]);
    h.close();
    await h.child.exited;
  }, 40_000);

  test("closing stdin makes the host exit 0", async () => {
    const h = startHost();
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 20_000);
});

/** A turn that needs no credential of its own: the fake API answers by the `SCEN:` tag of the prompt. */
function liveSpec(key: string, scen: string): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-5-5",
    history: [{ role: "user", content: `SCEN:${scen}` }], tools: [], mcpTools: [],
    workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" },
  });
}

describe("turn host pool protocol, a real text turn against a scripted API", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      stream: [{ textPieces: 3, pieceMs: 30 }],
      slow: [{ textPieces: 80, pieceMs: 100 }],
      steady: [{ textPieces: 10, pieceMs: 100 }],
      // A block index past what memory can address: the Rust host cannot make room for it.
      "broken-index": [{ text: "x", firstIndex: 2 ** 60 }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const textOf = (ev: Array<Record<string, unknown>>) => ev.filter((e) => e.e === "text").map((e) => e.d as string).join("");

  test("a crash inside one turn ends that turn alone, with error, end and exit: the others in the process go on, and new ones start", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`other\t${liveSpec("topic:crash-other", "steady")}`);
    await h.until(() => h.of("other").some((l) => l.includes('"e":"text"')));
    h.send(`t1\t${liveSpec("topic:crash", "broken-index")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const ev = events(h.of("t1"));
    expect(ev.slice(-2).map((e) => e.e)).toEqual(["error", "end"]);
    expect(String(ev.at(-2)!.msg)).toStartWith("turn host failed: ");
    expect(ev.at(-1)).toEqual({ e: "end" });
    await h.until(() => h.of("other").includes("\x01exit 0"));
    expect(events(h.of("other")).at(-2)!.e).toBe("done");
    h.send(`late\t${liveSpec("topic:crash-late", "stream")}`);
    await h.until(() => h.of("late").includes("\x01exit 0"));
    expect(events(h.of("late")).at(-2)!.e).toBe("done");
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("the answer streams in order and the turn ends done, then end, then the exit frame", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:live01", "stream")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const ev = events(h.of("t1"));
    const names = ev.map((e) => e.e as string);
    expect(names[0]).toBe("start");
    expect(names.indexOf("req")).toBeGreaterThan(0);
    expect(textOf(ev)).toBe("«1» «2» «3» ");
    expect(names.indexOf("usage")).toBeGreaterThan(-1);
    expect(names.at(-2)).toBe("done");
    expect(names.at(-1)).toBe("end");
    expect(names.filter((n) => n === "done" || n === "error" || n === "aborted")).toEqual(["done"]);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("«1» «2» «3» ");
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("the history comes back with the assistant's answer appended", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:live02", "stream")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const end = events(h.of("t1")).at(-1)!;
    const history = end.history as Array<{ role: string; content: unknown }>;
    expect(history.length).toBe(2);
    expect(history[1]!.role).toBe("assistant");
    expect(JSON.stringify(history[1]!.content)).toContain("«3»");
    h.close();
    await h.child.exited;
  }, 40_000);

  test("an abort mid-answer ends the turn aborted, with what was said, and marks a person's Stop", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:live03", "slow")}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"text"')));
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const ev = events(h.of("t1"));
    const names = ev.map((e) => e.e as string);
    expect(names).toContain("aborted");
    expect(names).not.toContain("done");
    expect(names.at(-1)).toBe("end");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
    expect(textOf(ev).length).toBeLessThan(80 * 4);
    h.close();
    await h.child.exited;
  }, 40_000);

  test("a kill frame silences that turn and leaves the other one alone", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`a\t${liveSpec("topic:live04a", "slow")}`);
    h.send(`b\t${liveSpec("topic:live04b", "stream")}`);
    await h.until(() => h.of("a").some((l) => l.includes('"e":"text"')));
    h.send("a\t\x01kill");
    await h.until(() => h.of("b").includes("\x01exit 0"));
    const seen = h.of("a").length;
    await new Promise((r) => setTimeout(r, 600));
    expect(h.of("a").length).toBe(seen);
    expect(h.of("a")).not.toContain("\x01exit 0");
    expect(events(h.of("b")).at(-1)!.e).toBe("end");
    h.close();
    await h.child.exited;
  }, 40_000);
});

/**
 * TOOL TURNS. The loop (round, tool call, result, next round), the file tools,
 * the permission gate, steer at a round boundary and the retry of a failed
 * round. The turn carries the file tools only.
 */
const FILE_TOOLS = CODING_TOOLS.filter((t) => ["read_file", "write_file", "edit_file"].includes(t.name));

function toolSpec(key: string, scen: string, workspace: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-5-5",
    history: [{ role: "user", content: `SCEN:${scen}` }], tools: FILE_TOOLS, mcpTools: [],
    workspace, server: { baseUrl: "http://127.0.0.1:1" }, ...extra,
  });
}

type Ev = Record<string, unknown>;
const textOf2 = (ev: Ev[]) => ev.filter((e) => e.e === "text").map((e) => e.d as string).join("");
const resultsOf = (ev: Ev[]) => ev.filter((e) => e.e === "tool_result");

describe("turn host pool protocol, tool turns against a scripted API", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "tool-write": [
        { text: "writing", tools: [{ name: "write_file", input: { path: "sub/out.txt", content: "hello\nworld\n" } }] },
        { text: "all written" },
      ],
      "tool-read": [
        { tools: [{ name: "read_file", input: { path: "in.txt", offset: 2, limit: 1 } }] },
        { text: "read it" },
      ],
      "tool-edit": [
        { tools: [{ name: "edit_file", input: { path: "e.txt", old: "beta", new: "BETA" } }] },
        { tools: [{ name: "edit_file", input: { path: "e.txt", old: "missing", new: "x" } }] },
        { text: "edited" },
      ],
      "tool-unknown": [
        { tools: [{ name: "no_such_tool", input: {} }] },
        { text: "gave up on it" },
      ],
      "tool-escape": [
        { tools: [{ name: "read_file", input: { path: "../../etc/hostname" } }, { name: "write_file", input: { path: "/etc/topics-contract-nope", content: "x" } }] },
        { text: "refused" },
      ],
      "tool-ask": [
        { tools: [{ name: "write_file", input: { path: "no.txt", content: "x" } }, { name: "read_file", input: { path: "yes.txt" } }] },
        { text: "described" },
      ],
      "tool-steer": [
        { tools: [{ name: "write_file", input: { path: "s.txt", content: "s" } }], holdMs: 500 },
        { text: "steered ok" },
      ],
      "tool-two": [
        { tools: [{ name: "write_file", input: { path: "a.txt", content: "A" } }, { name: "write_file", input: { path: "b.txt", content: "B" } }] },
        { text: "both" },
      ],
      slow: [{ textPieces: 80, pieceMs: 100 }],
      "retry-ok": [{ text: "after the retry", failFirst: { status: 529, times: 2 } }],
      "retry-400": [{ text: "never", failFirst: { status: 400, times: 5, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }) } }],
      "retry-abort": [{ text: "never", failFirst: { status: 529, times: 50 } }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), "turn-host-ws-")));
  const finish = async (h: ReturnType<typeof startHost>, id = "t1") => {
    await h.until(() => h.of(id).includes("\x01exit 0"));
    const ev = events(h.of(id));
    h.close();
    await h.child.exited;
    return ev;
  };

  test("a tool round: announce, args, exec, result, then the next round answers; the file is written", async () => {
    const ws = workspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool01", "tool-write", ws)}`);
    const ev = await finish(h);
    const names = ev.map((e) => e.e as string);
    const order = ["tool_start", "tool_args", "tool_exec", "tool_result"].map((n) => names.indexOf(n));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(ev.find((e) => e.e === "tool_start")!.name).toBe("write_file");
    expect(ev.find((e) => e.e === "tool_args" && !e.partial)!.args).toEqual({ path: "sub/out.txt", content: "hello\nworld\n" });
    expect(resultsOf(ev).length).toBe(1);
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
    expect(readFileSync(join(ws, "sub/out.txt"), "utf8")).toBe("hello\nworld\n");
    expect(names.filter((n) => n === "usage").length).toBe(2);
    expect(names.filter((n) => n === "done" || n === "error" || n === "aborted")).toEqual(["done"]);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("all written");
    expect(names.at(-1)).toBe("end");
  }, 40_000);

  test("the history comes back with the tool_use, its tool_result and the final answer, in the API's shape", async () => {
    const ws = workspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool02", "tool-write", ws)}`);
    const end = (await finish(h)).at(-1)!;
    const hist = end.history as Array<{ role: string; content: Array<Record<string, unknown>> | string }>;
    expect(hist.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const assistant = hist[1]!.content as Array<Record<string, unknown>>;
    expect(assistant.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(assistant[1]).toEqual({ type: "tool_use", id: expect.any(String), name: "write_file", input: { path: "sub/out.txt", content: "hello\nworld\n" } });
    const res = hist[2]!.content as Array<Record<string, unknown>>;
    expect(res[0]!.type).toBe("tool_result");
    expect(res[0]!.tool_use_id).toBe(assistant[1]!.id);
    expect(typeof res[0]!.content).toBe("string");
    expect(res[0]!.is_error).toBeUndefined();
    expect(hist[3]!.content).toEqual([{ type: "text", text: "all written" }]);
    // The request of round 2 carried the result, and the tools went with every request.
    const req = fake.requests.filter((r) => r.scen === "tool-write").at(-1)!;
    expect(req.round).toBe(1);
  }, 40_000);

  test("a chat turn past the threshold with no «parto: what, estimate» is asked for it", async () => {
    const asked = async (key: string, extra: Record<string, unknown>) => {
      const h = startHost({ fakeApi: fake });
      h.send(`t1\t${JSON.stringify({ ...JSON.parse(toolSpec(key, "tool-write", workspace())), ...extra })}`);
      const end = (await finish(h)).at(-1)!;
      return JSON.stringify(end.history).includes("«parto: <what>, <estimate>»");
    };
    const chat = { topics: { sessionKey: "topic:estimate" }, topicsTools: [] };
    expect(await asked("topic:estimate01", { ...chat, estimateAfterMs: 0 })).toBe(true);
    // Under the five minutes, and with no chat at all, nothing is added.
    expect(await asked("topic:estimate02", chat)).toBe(false);
    expect(await asked("topic:estimate03", { estimateAfterMs: 0 })).toBe(false);
  }, 40_000);

  test("read_file numbers the lines and honours offset and limit", async () => {
    const ws = workspace();
    writeFileSync(join(ws, "in.txt"), "one\ntwo\nthree\n");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool03", "tool-read", ws)}`);
    const ev = await finish(h);
    expect(resultsOf(ev)[0]!.r).toBe("     2\ttwo");
  }, 40_000);

  test("edit_file replaces once; a miss is an error result the model reads, and the turn goes on", async () => {
    const ws = workspace();
    writeFileSync(join(ws, "e.txt"), "alpha beta gamma");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool04", "tool-edit", ws)}`);
    const ev = await finish(h);
    expect(readFileSync(join(ws, "e.txt"), "utf8")).toBe("alpha BETA gamma");
    const r = resultsOf(ev);
    expect(r.length).toBe(2);
    expect(r[0]!.r).toBe("modificato e.txt");
    expect(r[1]!.err).toBe(true);
    expect(String(r[1]!.r)).toContain("non trovato");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("an unknown tool is an error result, not a dead turn", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool05", "tool-unknown", workspace())}`);
    const ev = await finish(h);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "tool sconosciuto: no_such_tool", err: true });
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("gave up on it");
  }, 40_000);

  test("paths outside the workspace are refused as results", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool06", "tool-escape", workspace())}`);
    const ev = await finish(h);
    const r = resultsOf(ev);
    expect(r.length).toBe(2);
    for (const x of r) { expect(x.err).toBe(true); expect(String(x.r)).toContain("percorso fuori dalla workspace"); }
    expect(existsSync("/etc/topics-contract-nope")).toBe(false);
  }, 40_000);

  test("in ask mode a write is denied with the reason and a read still runs", async () => {
    const ws = workspace();
    writeFileSync(join(ws, "yes.txt"), "y");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool07", "tool-ask", ws, { autonomy: "ask" })}`);
    const ev = await finish(h);
    const r = resultsOf(ev);
    expect(r[0]!.err).toBe(true);
    expect(String(r[0]!.r)).toContain("chiedi prima");
    expect(existsSync(join(ws, "no.txt"))).toBe(false);
    expect(r[1]!.r).toBe("     1\ty");
  }, 40_000);

  test("two calls in one round both run, in order, and both results go back in one user message", async () => {
    const ws = workspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool08", "tool-two", ws)}`);
    const ev = await finish(h);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("B");
    const hist = ev.at(-1)!.history as Array<{ role: string; content: Array<{ type: string }> }>;
    expect(hist[2]!.content.map((b) => b.type)).toEqual(["tool_result", "tool_result"]);
  }, 40_000);

  test("a steer that arrives during a tool round is taken at the boundary: journaled, and in the next request", async () => {
    const ws = workspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${toolSpec("topic:tool09", "tool-steer", ws)}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"tool_start"')));
    h.send(`t1\t${JSON.stringify({ t: "steer", item: { id: "s1", text: "also do the dishes" } })}`);
    const ev = await finish(h);
    const steered = ev.find((e) => e.e === "steered");
    expect(steered).toBeDefined();
    expect((steered!.items as Array<{ id: string }>)[0]!.id).toBe("s1");
    expect(ev.at(-1)!.steerLeft).toBeUndefined();
    const req = fake.requests.filter((r) => r.scen === "tool-steer").at(-1)!;
    expect(JSON.stringify(req.messages.at(-1))).toContain("also do the dishes");
  }, 40_000);

  test("a steer that arrives after the last round is handed back in end.steerLeft", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:tool10", "slow")}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"text"')));
    h.send(`t1\t${JSON.stringify({ t: "steer", item: { id: "s2", text: "late" } })}`);
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finish(h);
    expect((ev.at(-1)!.steerLeft as Array<{ id: string }>)[0]!.id).toBe("s2");
  }, 40_000);

  test("a 529 is retried with backoff, announced as retry events, and the round then succeeds", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:retry01", "retry-ok")}`);
    const ev = await finish(h);
    const retries = ev.filter((e) => e.e === "retry").map((e) => e.info as { attempt: number; maxAttempts: number; delayMs: number; reason: string });
    expect(retries.length).toBe(2);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2]);
    expect(retries[0]!.reason).toBe("API 529");
    expect(retries[0]!.maxAttempts).toBe(28);
    expect(retries[0]!.delayMs).toBeGreaterThanOrEqual(375);
    expect(retries[0]!.delayMs).toBeLessThanOrEqual(500);
    expect(retries[1]!.delayMs).toBeGreaterThanOrEqual(750);
    // An overload is not the plan's limit: it is said as itself, and nobody reads the windows.
    expect(ev.filter((e) => e.e === "refused").map((e) => e.reason)).toEqual(["API 529", "API 529"]);
    expect(ev.map((e) => e.e)).not.toContain("plan_usage");
    expect(textOf2(ev)).toBe("after the retry");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a 400 is not retried: the turn ends with an error naming the status", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:retry02", "retry-400")}`);
    const ev = await finish(h);
    expect(ev.filter((e) => e.e === "retry")).toEqual([]);
    const err = ev.find((e) => e.e === "error")!;
    expect(String(err.msg)).toContain("400");
    expect(String(err.msg)).toContain("bad request");
  }, 40_000);

  test("a Stop during the backoff wait ends the turn aborted at once, not after the wait", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${liveSpec("topic:retry03", "retry-abort")}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"retry"')));
    const t0 = Date.now();
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finish(h);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(ev.map((e) => e.e)).toContain("aborted");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
  }, 40_000);
});

/**
 * COMPACTION. The history a turn carries can pass the agent's ceiling or the
 * window, and the API can refuse it as too long: the host lightens it, says so
 * on the journal, and goes on. The expected shapes and numbers come from
 * `compaction.ts` itself, so the host compacts exactly as the server does.
 *
 * @covers RT-03
 * @covers CHAT-COMPACT-04
 * @covers CHAT-COMPACT-06
 */
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
const OVERHEAD = IDENTITY.length + JSON.stringify(FILE_TOOLS).length;
const LONG_MODEL_WINDOW = 1_000_000;

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });

/** Heavy old results in the middle, a light recent tail: the agent's ceiling fires. */
function cappedHistory(): AgentMessage[] {
  return [
    { role: "user", content: "Original request: tidy the files" },
    { role: "assistant", content: [toolUse("r1", "read_file", { path: "a.txt" })] },
    { role: "user", content: [result("r1", "A".repeat(6_000))] },
    { role: "assistant", content: [toolUse("w1", "write_file", { path: "b.txt", content: "B".repeat(3_000) })] },
    { role: "user", content: [result("w1", "scritto b.txt")] },
    { role: "assistant", content: [toolUse("r2", "read_file", { path: "c.txt" })] },
    { role: "user", content: [result("r2", "C".repeat(6_000))] },
    { role: "assistant", content: [toolUse("r3", "read_file", { path: "d.txt" })] },
    { role: "user", content: [result("r3", "D".repeat(2_000))] },
    { role: "assistant", content: [{ type: "text", text: "noted" }] },
    { role: "user", content: "and one more thing" },
    { role: "assistant", content: [{ type: "text", text: "sure" }] },
    { role: "user", content: "SCEN:compact-cap" },
  ] as AgentMessage[];
}

/** Long plain messages the lightening cannot touch: only cutting the oldest turns fits it. */
function fullHistory(scen: string): AgentMessage[] {
  return [
    { role: "user", content: "Original request: write the report" },
    { role: "assistant", content: [toolUse("t1", "read_file", { path: "r.txt" })] },
    { role: "user", content: [result("t1", "R".repeat(20_000))] },
    { role: "assistant", content: [{ type: "text", text: "noted" }] },
    { role: "user", content: `please also consider ${"y".repeat(50_000)}` },
    { role: "assistant", content: [toolUse("t2", "write_file", { path: "w.txt", content: "W".repeat(30_000) })] },
    { role: "user", content: [result("t2", "scritto w.txt")] },
    { role: "assistant", content: [{ type: "text", text: "half done" }] },
    { role: "user", content: "z".repeat(50_000) },
    { role: "assistant", content: [toolUse("t3", "read_file", { path: "s.txt" })] },
    { role: "user", content: [result("t3", "S".repeat(25_000))] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: `SCEN:${scen}` },
  ] as AgentMessage[];
}

/**
 * A conversation as the wire carries it, minus what only the prompt cache adds:
 * the host marks the last block with `cache_control`, turning a string content
 * into one text block, and the expected conversation is computed unmarked.
 */
function unmarked(messages: unknown[]): unknown[] {
  return messages.map((m) => {
    const { role, content } = m as { role: string; content: unknown };
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : (content as Array<Record<string, unknown>>);
    return { role, content: blocks.map(({ cache_control: _mark, ...b }) => b) };
  });
}

const TOO_LONG = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 300000 tokens > 200000 maximum" } });

describe("turn host pool protocol, compaction", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "compact-cap": [{ text: "compacted fine", inputTokens: 3_000 }],
      "compact-full": [{ text: "fits now", inputTokens: 40_000, failFirst: { status: 400, times: 1, body: TOO_LONG } }],
      "compact-images": [{ text: "compacted fine", inputTokens: 40_000 }],
      "compact-dead": [{ text: "never", failFirst: { status: 400, times: 9, body: TOO_LONG } }],
      "window-new": [{ text: "whole", inputTokens: 200_000 }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const run = async (spec: Record<string, unknown>) => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${JSON.stringify({ v: 1, model: "claude-sonnet-5-5", tools: FILE_TOOLS, mcpTools: [], workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" }, ...spec })}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const ev = events(h.of("t1"));
    h.close();
    await h.child.exited;
    return ev;
  };

  test("a history past the agent's ceiling is compacted before the first request: journaled, sent, handed back", async () => {
    const history = cappedHistory();
    const cap = 4_000;
    const { compactAt, compactTo } = compactionThresholds(LONG_MODEL_WINDOW, { calibrated: false, capTokens: cap });
    const want = compact(history, { windowTokens: LONG_MODEL_WINDOW, overheadChars: OVERHEAD, charsPerToken: 4, compactAt, compactTo, clipAt: 0.75 });
    expect(want.after).toBeLessThan(want.before);

    const ev = await run({ sessionKey: "topic:compact01", history, compactAtTokens: cap, calibration: { charsPerToken: 4, calibrated: false } });
    const names = ev.map((e) => e.e as string);
    const compactions = ev.filter((e) => e.e === "compaction");
    expect(compactions.length).toBe(1);
    expect(compactions[0]!.m).toEqual({ trigger: "auto", preTokens: want.before, postTokens: want.after });
    expect(names.indexOf("compaction")).toBeLessThan(names.indexOf("req"));
    // The request carried the compacted conversation, not the one in the spec.
    const req = fake.requests.filter((r) => r.scen === "compact-cap").at(-1)!;
    expect(unmarked(req.messages)).toEqual(unmarked(want.messages));
    const end = ev.at(-1)!;
    expect(unmarked(end.history as unknown[])).toEqual(unmarked([...want.messages, { role: "assistant", content: [{ type: "text", text: "compacted fine" }] }]));
    // The old results became placeholders, the request and the recent tail are whole.
    expect(JSON.stringify(end.history)).not.toContain("A".repeat(100));
    expect(unmarked((end.history as AgentMessage[]).slice(0, 1))).toEqual(unmarked(history.slice(0, 1)));
    // The ratio the API's count implies rides back on `end`, for the next turn.
    expect(end.calibration).toEqual({ charsPerToken: charsPerTokenFrom(estimateChars(want.messages, OVERHEAD), 3_000), calibrated: true });
    expect(names).toContain("done");
  }, 40_000);

  test("images weigh what the API charges for them: they fill the ceiling, old ones become their placeholder, and the text ratio leaves them out", async () => {
    // A PNG header of 2000x1500: its size is all the estimate reads. The unmeasurable one weighs the flat guess.
    const header = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from([0, 0, 7, 0xd0, 0, 0, 5, 0xdc, 8, 6, 0, 0, 0]), Buffer.alloc(200)]).toString("base64");
    const shot = (n: number, data: string) => [
      { role: "assistant", content: [toolUse(`i${n}`, "read_file", { path: `shot-${n}.png` })] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `i${n}`, content: [
        { type: "text", text: `shot-${n}.png (2000x1500, image attached)` },
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
      ] }] },
    ];
    const history = [
      { role: "user", content: `Look at these ${"t".repeat(30_000)}` },
      ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => shot(n, n === 2 ? Buffer.from("no picture").toString("base64") : header)),
      { role: "assistant", content: [{ type: "text", text: "noted" }] },
      { role: "user", content: "SCEN:compact-images" },
    ] as AgentMessage[];
    const cap = 25_000;
    const { compactAt, compactTo } = compactionThresholds(LONG_MODEL_WINDOW, { calibrated: false, capTokens: cap });
    const want = compact(history, { windowTokens: LONG_MODEL_WINDOW, overheadChars: OVERHEAD, charsPerToken: 4, compactAt, compactTo, clipAt: 0.75 });
    const left = estimateImageTokensTotal(want.messages);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(estimateImageTokensTotal(history));

    const ev = await run({ sessionKey: "topic:compact-images", history, compactAtTokens: cap, calibration: { charsPerToken: 4, calibrated: false } });
    expect(ev.filter((e) => e.e === "compaction").map((e) => e.m)).toEqual([{ trigger: "auto", preTokens: want.before, postTokens: want.after }]);
    const req = fake.requests.filter((r) => r.scen === "compact-images").at(-1)!;
    expect(unmarked(req.messages)).toEqual(unmarked(want.messages));
    expect(ev.at(-1)!.calibration).toEqual({ charsPerToken: charsPerTokenFrom(estimateChars(want.messages, OVERHEAD), 40_000 - left), calibrated: true });
  }, 40_000);

  test("a 'prompt is too long' 400 is a measurement: recalibrate, cut the oldest turns, announce it, redo the round", async () => {
    const history = fullHistory("compact-full");
    const sent = estimateChars(history, OVERHEAD);
    const ratio = charsPerTokenFrom(sent, 300_000);
    const want = compact(history, { windowTokens: 200_000, overheadChars: OVERHEAD, charsPerToken: ratio, compactAt: COMPACT_AT, compactTo: COMPACT_TO });
    expect(want.droppedMessages).toBeGreaterThan(0);

    const ev = await run({ sessionKey: "topic:compact02", history, calibration: { charsPerToken: 4, calibrated: false } });
    const names = ev.map((e) => e.e as string);
    expect(ev.find((e) => e.e === "compaction")!.m).toEqual({ trigger: "auto", preTokens: want.before, postTokens: want.after });
    const retries = ev.filter((e) => e.e === "retry").map((e) => e.info);
    expect(retries).toEqual([{ attempt: 1, maxAttempts: 2, delayMs: 0, reason: "contesto pieno: compatto e riprovo" }]);
    expect(names.indexOf("compaction")).toBeLessThan(names.indexOf("retry"));
    const reqs = fake.requests.filter((r) => r.scen === "compact-full");
    expect(reqs.length).toBe(2);
    expect(unmarked(reqs[1]!.messages)).toEqual(unmarked(want.messages));
    // The initial request survives with the notice that quotes the person's removed words.
    const head = JSON.stringify(reqs[1]!.messages[0]);
    expect(head).toContain("Original request: write the report");
    expect(head).toContain("earlier messages of this conversation were removed");
    expect(head).toContain("please also consider");
    const end = ev.at(-1)!;
    expect(unmarked(end.history as unknown[])).toEqual(unmarked([...want.messages, { role: "assistant", content: [{ type: "text", text: "fits now" }] }]));
    // The first request left its prompt-cache mark on the last tool schema, so
    // the redone round counts it in the overhead.
    expect(end.calibration).toEqual({ charsPerToken: charsPerTokenFrom(estimateChars(want.messages, OVERHEAD + JSON.stringify({ cache_control: MARK }).length - 1), 40_000), calibrated: true });
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("fits now");
  }, 40_000);

  test("a release newer than every row reads the window of its family's newest one, not an older minor's", async () => {
    // About 250k tokens: past the threshold of a 200k window, far from that of 1M.
    // Many turns, so the oldest could be dropped: one huge message is kept whole and would hide a compaction.
    const turn = [{ role: "user", content: "x".repeat(50_000) }, { role: "assistant", content: [{ type: "text", text: "noted" }] }];
    const history = [...Array.from({ length: 20 }, () => turn).flat(), { role: "user", content: "SCEN:window-new" }];
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-7", "claude-opus-6"]) {
      expect(contextWindowFor(model).tokens).toBe(LONG_MODEL_WINDOW);
      const ev = await run({ sessionKey: `topic:window-${model}`, model, history, calibration: { charsPerToken: 4, calibrated: false } });
      expect(ev.filter((e) => e.e === "compaction")).toEqual([]);
      expect(ev.map((e) => e.e)).toContain("done");
    }
  }, 60_000);

  test("when compacting frees nothing more, the turn ends with the readable full-context error, not the raw 400", async () => {
    const ev = await run({ sessionKey: "topic:compact03", history: fullHistory("compact-dead") });
    const err = ev.find((e) => e.e === "error")!;
    expect(String(err.msg)).toContain("Contesto pieno");
    expect(String(err.msg)).toContain("300000 token contro un tetto di 200000");
    expect(ev.filter((e) => e.e === "retry").length).toBeLessThanOrEqual(2);
    expect(ev.map((e) => e.e)).not.toContain("done");
    expect(ev.at(-1)!.e).toBe("end");
  }, 40_000);
});

/**
 * RENEWAL OF THE ACCESS. An OAuth token past its margin before the turn, or
 * refused with a 401 in the middle of it, is renewed with the refresh token
 * against the token endpoint (`OAUTH_TOKEN_URL_OVERRIDE`, loopback only), and
 * the rotated pair is written back to the credential file under its lock.
 *
 * @covers RT-02
 * @covers CHAT-REL-06
 */
describe("turn host pool protocol, renewing the access", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "auth-expired": [{ text: "renewed and answered" }],
      "auth-401": [
        { tools: [{ name: "write_file", input: { path: "x.txt", content: "x" } }] },
        { text: "after the renewal", requireToken: "fake-renewed-1" },
      ],
      "auth-dead": [{ text: "never" }],
      "auth-stop": [{ text: "never", requireToken: "fake-renewed-1" }],
      "auth-long": [{ textPieces: 60, pieceMs: 100 }],
      "auth-short": [{ text: "hi" }],
      "auth-lock": [{ text: "used the disk's token" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const credentialPath = (home: string) => join(home, ".claude", ".credentials.json");
  const writeCredentials = (home: string, oauth: Record<string, unknown>) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(credentialPath(home), JSON.stringify({ claudeAiOauth: { scopes: ["user:inference"], subscriptionType: "max", ...oauth }, otherApp: { keep: true } }));
  };
  const reset = () => { fake.tokenRequests.length = 0; fake.oauth.status = 200; fake.oauth.body = null; fake.oauth.delayMs = 0; };
  const env = () => ({ OAUTH_TOKEN_URL_OVERRIDE: fake.tokenUrl });
  const finish = async (h: ReturnType<typeof startHost>) => {
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const ev = events(h.of("t1"));
    h.close();
    await h.child.exited;
    return ev;
  };

  test("a token past its margin is renewed before the first request, and the rotated pair is saved 0600 with the rest of the file kept", async () => {
    reset();
    const h = startHost({ fakeApi: fake, env: env(), prepare: (home) => writeCredentials(home, { accessToken: "a-old", refreshToken: "r-old", expiresAt: Date.now() + 60_000 }) });
    const t0 = Date.now();
    h.send(`t1\t${liveSpec("topic:auth01", "auth-expired")}`);
    const ev = await finish(h);
    expect(fake.tokenRequests.length).toBe(1);
    expect(fake.tokenRequests[0]!.body).toMatchObject({ grant_type: "refresh_token", refresh_token: "r-old", client_id: expect.any(String) });
    expect(String(fake.tokenRequests[0]!.headers["anthropic-beta"])).toContain("oauth-2025-04-20");
    const req = fake.requests.filter((r) => r.scen === "auth-expired").at(-1)!;
    expect(req.authorization).toBe("Bearer fake-renewed-1");
    const doc = JSON.parse(readFileSync(credentialPath(h.home), "utf8"));
    expect(doc.claudeAiOauth).toMatchObject({ accessToken: "fake-renewed-1", refreshToken: "fake-refresh-1", subscriptionType: "max" });
    expect(doc.claudeAiOauth.expiresAt).toBeGreaterThanOrEqual(t0 + 28_800_000);
    expect(doc.claudeAiOauth.expiresAt).toBeLessThan(Date.now() + 28_800_000 + 1_000);
    expect(doc.otherApp).toEqual({ keep: true });
    // Windows has no mode bits: the folder of the profile is what keeps it private.
    if (process.platform !== "win32") expect(statSync(credentialPath(h.home)).mode & 0o777).toBe(0o600);
    expect(existsSync(`${credentialPath(h.home)}.lock`)).toBe(false);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a 401 in the middle of a turn renews the token once, announces it, and retries the round with the new one", async () => {
    reset();
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-ws-")));
    const h = startHost({ fakeApi: fake, env: env(), prepare: (home) => writeCredentials(home, { accessToken: "a-stale", refreshToken: "r-live", expiresAt: Date.now() + 3_600_000 }) });
    h.send(`t1\t${toolSpec("topic:auth02", "auth-401", ws)}`);
    const ev = await finish(h);
    const reqs = fake.requests.filter((r) => r.scen === "auth-401");
    expect(reqs.map((r) => [r.round, r.authorization])).toEqual([[0, "Bearer a-stale"], [1, "Bearer a-stale"], [1, "Bearer fake-renewed-1"]]);
    expect(fake.tokenRequests.length).toBe(1);
    expect(fake.tokenRequests[0]!.body.refresh_token).toBe("r-live");
    expect(ev.filter((e) => e.e === "retry").map((e) => e.info)).toEqual([{ attempt: 1, maxAttempts: 28, delayMs: 0, reason: "API 401" }]);
    expect(JSON.parse(readFileSync(credentialPath(h.home), "utf8")).claudeAiOauth.accessToken).toBe("fake-renewed-1");
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("after the renewal");
  }, 40_000);

  test("a Stop while a refused token is being renewed ends the turn: no request goes out with the new one", async () => {
    reset();
    fake.oauth.delayMs = 700;
    const h = startHost({ fakeApi: fake, env: env(), prepare: (home) => writeCredentials(home, { accessToken: "a-stale", refreshToken: "r-live", expiresAt: Date.now() + 3_600_000 }) });
    h.send(`t1\t${liveSpec("topic:auth-stop", "auth-stop")}`);
    await h.until(() => fake.tokenRequests.length > 0);
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finish(h);
    expect(ev.map((e) => e.e)).toContain("aborted");
    expect(fake.requests.filter((r) => r.scen === "auth-stop").length).toBe(1);
  }, 40_000);

  test.skipIf(process.platform !== "darwin")("a Keychain that is slow to answer holds its own turn, not the others in the process", async () => {
    const bin = mkdtempSync(join(tmpdir(), "slow-security-"));
    writeFileSync(join(bin, "security"), "#!/bin/sh\nsleep 0.7\nexit 44\n", { mode: 0o755 });
    const h = startHost({ fakeApi: fake, env: { TOPICS_CREDENTIALS_KEYCHAIN: "1", PATH: `${bin}:${process.env.PATH}` } });
    const texts = () => h.of("a").filter((l) => l.includes('"e":"text"')).length;
    h.send(`a\t${liveSpec("topic:auth-kc-a", "auth-long")}`);
    await h.until(() => texts() > 0);
    h.send(`b\t${liveSpec("topic:auth-kc-b", "auth-short")}`);
    let [seen, last, gap] = [texts(), Date.now(), 0];
    await h.until(() => {
      if (texts() > seen) { gap = Math.max(gap, Date.now() - last); [seen, last] = [texts(), Date.now()]; }
      return h.of("b").includes("\x01exit 0");
    });
    expect(Math.max(gap, Date.now() - last)).toBeLessThan(600);
    h.send(`a\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    await finishTurn(h, "a");
  }, 40_000);

  test("a refused renewal ends the turn with the sentence that says to log in again, and the file is left as it was", async () => {
    reset();
    fake.oauth.status = 400;
    fake.oauth.body = { error: "invalid_grant", error_description: "refresh token revoked" };
    const h = startHost({ fakeApi: fake, env: env(), prepare: (home) => writeCredentials(home, { accessToken: "a-old", refreshToken: "r-dead", expiresAt: Date.now() - 1_000 }) });
    h.send(`t1\t${liveSpec("topic:auth03", "auth-dead")}`);
    const ev = await finish(h);
    const err = String(ev.find((e) => e.e === "error")!.msg);
    expect(err).toContain("sessione Claude scaduta");
    expect(err).toContain("/login");
    expect(fake.requests.filter((r) => r.scen === "auth-dead")).toEqual([]);
    expect(JSON.parse(readFileSync(credentialPath(h.home), "utf8")).claudeAiOauth.refreshToken).toBe("r-dead");
  }, 40_000);

  test("while another process holds the lock, the host waits, re-reads, and uses the pair that process saved without renewing again", async () => {
    reset();
    let home = "";
    const h = startHost({ fakeApi: fake, env: env(), prepare: (dir) => {
      home = dir;
      writeCredentials(dir, { accessToken: "a-old", refreshToken: "r-old", expiresAt: Date.now() - 1_000 });
      writeFileSync(`${credentialPath(dir)}.lock`, JSON.stringify({ pid: 999_999, at: Date.now() }));
    } });
    h.send(`t1\t${liveSpec("topic:auth04", "auth-lock")}`);
    await new Promise((r) => setTimeout(r, 600));
    expect(fake.requests.filter((r) => r.scen === "auth-lock")).toEqual([]);
    writeCredentials(home, { accessToken: "a-disk", refreshToken: "r-disk", expiresAt: Date.now() + 3_600_000 });
    unlinkSync(`${credentialPath(home)}.lock`);
    const ev = await finish(h);
    expect(fake.tokenRequests.length).toBe(0);
    expect(fake.requests.filter((r) => r.scen === "auth-lock").at(-1)!.authorization).toBe("Bearer a-disk");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);
});

/**
 * Shared by the groups below: one turn through the pool protocol, run to its
 * exit frame, with the journal parsed.
 */
const BASH_TOOL = CODING_TOOLS.filter((t) => t.name === "bash");

function fullSpec(key: string, scen: string, workspace: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-5-5",
    history: [{ role: "user", content: `SCEN:${scen}` }], tools: [...FILE_TOOLS, ...BASH_TOOL], mcpTools: [],
    workspace, server: { baseUrl: "http://127.0.0.1:1" }, ...extra,
  });
}

const newWorkspace = () => realpathSync(mkdtempSync(join(tmpdir(), "turn-host-ws-")));

async function finishTurn(h: ReturnType<typeof startHost>, id = "t1"): Promise<Ev[]> {
  await h.until(() => h.of(id).includes("\x01exit 0"));
  const ev = events(h.of(id));
  h.close();
  await h.child.exited;
  return ev;
}

/** The text of a tool_result block of a request, whatever shape the content has. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return (content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

/** Every tool_result block of the last request of a scenario. */
function lastResults(fake: FakeAnthropic, scen: string): Array<{ tool_use_id: string; content: unknown; is_error?: boolean }> {
  const req = fake.requests.filter((r) => r.scen === scen).at(-1)!;
  const last = req.messages.at(-1) as { content: Array<Record<string, unknown>> };
  return last.content.filter((b) => b.type === "tool_result") as never;
}

/**
 * A SPENT ACCOUNT (`retry.ts` `onSaturated`/`onAccountExhausted`, `auth.ts`
 * `switchAccountAfterExhaustion`, `usage-window.ts`, `base-url.ts`). Each
 * credential file is an account. A 429 is read against the plan's windows: a
 * spent one journals `plan_usage` and `hold`, and the same round goes on at
 * once with the next account; with none left the turn ends naming them all. A
 * 429 with free windows is the per-minute kind and waits as before. The account
 * engine behind a loopback base URL has the last word on its own 429.
 *
 * @covers CCLI-04
 */
describe("turn host pool protocol, a spent account", () => {
  const FIRST = "Bearer e2e-fake-access";
  const SECOND = "Bearer second-access";
  const USAGE = "/api/oauth/usage";
  const CREDIT = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });
  const soon = Date.now() + 2 * 3_600_000;
  const later = Date.now() + 5 * 86_400_000;
  // The endpoint's own date shape: microseconds and an offset, not `Z`.
  const windows = (five: number, seven: number) => ({
    five_hour: { utilization: five, resets_at: new Date(soon).toISOString().replace("Z", "000+00:00") },
    seven_day: { utilization: seven, resets_at: new Date(later).toISOString().replace("Z", "000+00:00") },
  });
  const observed = (five: number, seven: number) => ({ fiveHour: { utilization: five, resetsAtMs: soon }, sevenDay: { utilization: seven, resetsAtMs: later } });
  const FIVE_HOUR_HOLD = { untilMs: soon, window: "five_hour", reason: "finestra di 5 ore del piano esaurita" };
  const busy = [{ name: "bash", input: { command: "sleep 0.8" } }];
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "acct-429": [{ tools: busy, failFirst: { status: 429, times: 1 } }, { text: "went on" }],
      "acct-credit": [{ text: "paid by the other", failFirst: { status: 400, times: 1, body: CREDIT } }],
      "acct-none": [{ text: "never", failFirst: { status: 429, times: 9 } }],
      "acct-unknown": [{ text: "never", failFirst: { status: 429, times: 9 } }],
      "acct-minute": [{ text: "waited", failFirst: { status: 429, times: 1 } }],
      "acct-engine": [{ text: "never", failFirst: { status: 429, times: 9, body: "every account is capped" } }],
      "acct-seed": [{ tools: busy }, { text: "freed" }],
      "acct-told": [{ text: "never", failFirst: { status: 429, times: 9 } }],
      "acct-beside": [{ tools: [{ name: "bash", input: { command: "echo up; sleep 6" } }] }, { text: "beside" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const secondAccount = (home: string) => {
    mkdirSync(join(home, ".jcode"), { recursive: true });
    writeFileSync(join(home, ".jcode", "auth.json"), JSON.stringify({ anthropic_accounts: [{ access: "second-access", refresh: "second-refresh", expires: 4_102_444_800_000 }] }));
  };
  /** The dashboard is the fake API too, never the account engine of this machine. */
  const host = (prepare?: (home: string) => void) => startHost({
    fakeApi: fake, prepare, env: { OAUTH_USAGE_URL_OVERRIDE: `${fake.baseUrl}${USAGE}`, TOPICS_SWITCHBOARD_URL: fake.baseUrl },
  });
  const sent = (scen: string) => fake.requests.filter((r) => r.scen === scen).map((r) => r.authorization);
  const EFFECTS = ["plan_usage", "hold", "retry"];
  /** What the turn told the server about the plan, without the times. */
  const effects = (ev: Ev[]) => ev.filter((e) => EFFECTS.includes(e.e as string)).map(({ at: _at, ...e }) => e);
  const errorOf = (ev: Ev[]) => String(ev.find((e) => e.e === "error")?.msg);

  test("a 429 on a spent window holds the plan, moves the round to the next account at once, and lifts the hold when that account's windows are free", async () => {
    fake.pages[USAGE] = (auth) => (auth === FIRST ? windows(100, 40) : windows(12, 40));
    const h = host(secondAccount);
    const t0 = Date.now();
    h.send(`t1\t${fullSpec("topic:acct01", "acct-429", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(sent("acct-429")).toEqual([FIRST, SECOND, SECOND]);
    expect(effects(ev)).toEqual([
      { e: "plan_usage", u: observed(100, 40) },
      { e: "hold", hold: FIVE_HOUR_HOLD },
      { e: "retry", info: { attempt: 1, maxAttempts: 28, delayMs: 0, reason: "API 429" } },
      { e: "plan_usage", u: observed(12, 40) },
      { e: "hold", hold: null, lifted: { window: "five_hour", untilMs: soon } },
    ]);
    for (const e of ev.filter((x) => x.e === "plan_usage" || x.e === "hold")) {
      expect(e.at as number).toBeGreaterThanOrEqual(t0);
      expect(e.at as number).toBeLessThanOrEqual(Date.now());
    }
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("went on");
  }, 40_000);

  test("the spent window is on the journal of every turn of the host as soon as it is read, not at each one's next pause", async () => {
    fake.pages[USAGE] = () => windows(100, 40);
    const h = host();
    h.send(`b\t${fullSpec("topic:acct08b", "acct-beside", newWorkspace())}`);
    await h.until(() => h.of("b").some((l) => l.includes('"e":"cmd_start"')));
    h.send(`t1\t${fullSpec("topic:acct08", "acct-told", newWorkspace())}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const told = [{ e: "plan_usage", u: observed(100, 40) }, { e: "hold", hold: FIVE_HOUR_HOLD }];
    // The other turn is still inside its command: the news did not wait for it.
    expect(events(h.of("b")).map((e) => e.e)).not.toContain("cmd_end");
    expect(effects(events(h.of("b")))).toEqual(told);
    expect(effects(events(h.of("t1")))).toEqual(told);
    h.child.kill(); // the command outlives the assertion on purpose
    await h.child.exited;
  }, 40_000);

  test("the end of a hold is on the journal while the turn that found it is still inside its command", async () => {
    fake.pages[USAGE] = () => windows(5, 40);
    const h = host();
    h.send(`t1\t${fullSpec("topic:acct09", "acct-beside", newWorkspace(), { hold: { sinceMs: Date.now(), ...FIVE_HOUR_HOLD } })}`);
    await h.until(() => events(h.of("t1")).some((e) => e.e === "hold"));
    expect(events(h.of("t1")).map((e) => e.e)).not.toContain("cmd_end");
    h.child.kill(); // the command outlives the assertion on purpose
    await h.child.exited;
  }, 40_000);

  test("a 400 for credit switches too, without asking for the windows; the next turn of the same host starts on the account that pays", async () => {
    let asked = 0;
    fake.pages[USAGE] = () => { asked++; return windows(1, 1); };
    const h = host(secondAccount);
    h.send(`a\t${fullSpec("topic:acct02", "acct-credit", newWorkspace())}`);
    await h.until(() => h.of("a").includes("\x01exit 0"));
    expect(sent("acct-credit")).toEqual([FIRST, SECOND]);
    expect(effects(events(h.of("a")))).toEqual([{ e: "retry", info: { attempt: 1, maxAttempts: 28, delayMs: 0, reason: "API 400 credit exhausted" } }]);
    h.send(`t1\t${fullSpec("topic:acct02b", "acct-credit", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(sent("acct-credit")).toEqual([FIRST, SECOND, SECOND]);
    expect(ev.map((e) => e.e)).toContain("done");
    expect(asked).toBe(0);
  }, 40_000);

  test("with every account spent the turn ends naming each one and the first reset, and the next turn says so before any request", async () => {
    fake.pages[USAGE] = (auth) => (auth === FIRST ? windows(100, 100) : windows(100, 3));
    const h = host(secondAccount);
    h.send(`a\t${fullSpec("topic:acct03", "acct-none", newWorkspace())}`);
    await h.until(() => h.of("a").includes("\x01exit 0"));
    const [until5h, untilWeek] = [new Date(soon).toISOString(), new Date(later).toISOString()];
    const message = `API 429: usage window exhausted, resets at ${until5h}: every account is spent: ~/.claude/.credentials.json (until ${untilWeek}), ~/.jcode/auth.json (until ${until5h})`;
    const first = events(h.of("a"));
    expect(errorOf(first)).toBe(message);
    expect(sent("acct-none")).toEqual([FIRST, SECOND]);
    // The longer wall wins: the second account's shorter one does not replace the week.
    expect(effects(first).filter((e) => e.e === "hold")).toEqual([{ e: "hold", hold: { untilMs: later, window: "seven_day", reason: "finestra settimanale del piano esaurita" } }]);
    h.send(`t1\t${fullSpec("topic:acct03b", "acct-none", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(errorOf(ev)).toBe(message);
    expect(sent("acct-none").length).toBe(2);
    expect(ev.at(-1)!.e).toBe("end");
  }, 40_000);

  test("a spent window on a token that is no longer any account's ends the turn with the hour, not with retries", async () => {
    const h = host();
    fake.pages[USAGE] = () => {
      unlinkSync(join(h.home, ".claude", ".credentials.json"));
      return windows(100, 3);
    };
    h.send(`t1\t${fullSpec("topic:acct04", "acct-unknown", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(errorOf(ev)).toBe(`API 429: usage window exhausted, resets at ${new Date(soon).toISOString()}`);
    expect(sent("acct-unknown").length).toBe(1);
  }, 40_000);

  test("a 429 with free windows is the per-minute kind: it waits and tries again on the same account, and holds nothing", async () => {
    fake.pages[USAGE] = () => windows(60, 40);
    const h = host(secondAccount);
    h.send(`t1\t${fullSpec("topic:acct05", "acct-minute", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(sent("acct-minute")).toEqual([FIRST, FIRST]);
    expect(effects(ev).map((e) => e.e)).toEqual(["plan_usage", "retry"]);
    // The refusal is said before the windows are read, and the windows still reach the server.
    expect(ev.filter((e) => ["refused", "plan_usage", "retry"].includes(e.e as string)).map((e) => e.e)).toEqual(["refused", "plan_usage", "retry"]);
    expect(ev.find((e) => e.e === "refused")!.reason).toBe("API 429");
    expect((ev.find((e) => e.e === "plan_usage")!.u as { fiveHour: { utilization: number } }).fiveHour.utilization).toBe(60);
    const info = ev.find((e) => e.e === "retry")!.info as { delayMs: number; reason: string };
    expect(info.reason).toBe("API 429");
    expect(info.delayMs).toBeGreaterThanOrEqual(375);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("waited");
  }, 40_000);

  test("a 429 the account engine answered after giving up on its hold ends the turn in its words; an old one of its events does not", async () => {
    fake.pages[USAGE] = () => windows(100, 3);
    fake.pages["/api/proxy-status"] = () => ({ recentEvents: [{ type: "cap-exhausted", ts: Date.now() }] });
    const engine = await finishTurn((() => { const h = host(secondAccount); h.send(`t1\t${fullSpec("topic:acct06", "acct-engine", newWorkspace())}`); return h; })());
    expect(errorOf(engine)).toMatch(/^The account engine held this request \d+s and no account freed up: every account is capped$/);
    expect(effects(engine)).toEqual([]);
    expect(sent("acct-engine")).toEqual([FIRST]);
    fake.pages["/api/proxy-status"] = () => ({ recentEvents: [{ type: "cap-exhausted", ts: Date.now() - 60_000 }] });
    const stale = await finishTurn((() => { const h = host(secondAccount); h.send(`t1\t${fullSpec("topic:acct06b", "acct-engine", newWorkspace())}`); return h; })());
    delete fake.pages["/api/proxy-status"];
    expect(errorOf(stale)).toContain("every account is spent");
    expect(sent("acct-engine")).toEqual([FIRST, FIRST, SECOND]);
  }, 40_000);

  test("a hold the server had at spawn is lifted by a round that goes through: an outage at once, a plan window once it reads free", async () => {
    fake.pages[USAGE] = () => windows(5, 40);
    const run = async (id: string, hold: Record<string, unknown>) => {
      const h = host();
      h.send(`t1\t${fullSpec(`topic:${id}`, "acct-seed", newWorkspace(), { hold: { sinceMs: Date.now(), ...hold } })}`);
      return effects(await finishTurn(h));
    };
    expect(await run("acct07", { untilMs: soon, window: "api-down", reason: "down" })).toEqual([{ e: "hold", hold: null, lifted: { window: "api-down", untilMs: soon } }]);
    expect(await run("acct07b", FIVE_HOUR_HOLD)).toEqual([
      { e: "plan_usage", u: observed(5, 40) },
      { e: "hold", hold: null, lifted: { window: "five_hour", untilMs: soon } },
    ]);
  }, 40_000);
});

/**
 * WHAT A REFUSAL OR A STOP TELLS. A `retry-after` can be a date; the refusal
 * of the long window says what to pick instead; a stopped turn hands over what
 * its finished rounds cost.
 *
 * @covers CCLI-04
 */
describe("turn host pool protocol, refusals and stops", () => {
  let fake: FakeAnthropic;
  const NO_LONG_WINDOW = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "The long context beta is not yet available for this subscription." } });
  const busy = { status: 503, times: 1, retryAfterSec: "" };
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "said-date": [{ text: "came back", failFirst: busy }],
      "said-window": [{ text: "never", failFirst: { status: 400, times: 9, body: NO_LONG_WINDOW } }],
      "said-stop": [
        { text: "First. ", tools: [{ name: "bash", input: { command: "true" } }], inputTokens: 500, cache: { read: 40, creation: 8, creation1h: 8 } },
        { text: "Second. ", tools: [{ name: "bash", input: { command: "sleep 30" } }] },
      ],
      "said-cut": [
        { text: "First. ", tools: [{ name: "bash", input: { command: "true" } }] },
        { textPieces: 80, pieceMs: 100 },
      ],
    });
  });
  afterAll(async () => { await fake.close(); });

  const start = (scen: string, extra: Record<string, unknown> = {}) => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec(`topic:${scen}`, scen, newWorkspace(), extra)}`);
    return h;
  };

  test("a retry-after written as a date is waited for", async () => {
    busy.retryAfterSec = new Date(Date.now() + 3_000).toUTCString();
    const ev = await finishTurn(start("said-date"));
    const { delayMs } = ev.find((e) => e.e === "retry")!.info as { delayMs: number };
    expect(delayMs).toBeGreaterThan(1_000);
    expect(delayMs).toBeLessThanOrEqual(3_000);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("came back");
  }, 40_000);

  test("a subscription without the long window is told so, with what to pick instead", async () => {
    const ev = await finishTurn(start("said-window", { model: "claude-haiku-4-5[1m]" }));
    expect(ev.find((e) => e.e === "error")!.msg).toBe(spiegaErrore(400, NO_LONG_WINDOW, "claude-haiku-4-5[1m]"));
  }, 40_000);

  test("a Stop while a tool runs ends the turn with its prose so far and the usage of the rounds it finished", async () => {
    const h = start("said-stop");
    await h.until(() => h.of("t1").filter((l) => l.includes('"e":"cmd_start"')).length === 2);
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    // Said once each on the journal; `result` is the last round's prose again, as in the server's own loop.
    expect(ev.filter((e) => e.e === "text").map((e) => e.d)).toEqual(["First. ", "Second. "]);
    expect(ev.find((e) => e.e === "aborted")!.m).toEqual({
      result: "Second. ", turnEnd: { end: "cancelled", cause: "user" },
      usage: { inputTokens: 558, outputTokens: 40, cacheRead: 40, cacheCreation: 8, cacheCreation1h: 8 },
    });
  }, 40_000);

  test("a Stop in the middle of an answer keeps the prose of the finished rounds in the outcome and every piece already said on the journal", async () => {
    const h = start("said-cut");
    const said = () => events(h.of("t1")).filter((e) => e.e === "text").map((e) => String(e.d)).join("");
    await h.until(() => said().length > "First. ".length);
    const before = said();
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    expect(ev.find((e) => e.e === "aborted")!.m).toEqual({ result: "First. ", turnEnd: { end: "cancelled", cause: "user" } });
    expect(ev.filter((e) => e.e === "text").map((e) => String(e.d)).join("")).toStartWith(before);
    expect(before).toStartWith("First. ");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
  }, 40_000);
});

/**
 * THE HOST'S LOG. The server files a line that starts with `[native] ` in its
 * own log, where `scripts/token-audit.ts` counts rounds and compactions, and
 * anything else in the error log. Read from a pool and from a host that serves
 * one turn.
 *
 * @covers CCLI-04
 */
describe("turn host pool protocol, the lines it logs", () => {
  let fake: FakeAnthropic;
  // A new API for each test: it counts the failures it has served.
  beforeEach(async () => {
    fake = await startFakeAnthropic({
      "log-turn": [
        { tools: [{ name: "bash", input: { command: "echo hi" } }], failFirst: { status: 529, times: 1, body: "overloaded for now" }, inputTokens: 700, cache: { read: 30, creation: 20, creation1h: 0 } },
        { text: "logged" },
      ],
      "log-compact": [{ text: "fits now", failFirst: { status: 400, times: 1, body: TOO_LONG } }],
    });
  });
  afterEach(async () => { await fake.close(); });

  const run = async (pool: boolean, scen: string, extra: Record<string, unknown> = {}, prepare?: (home: string) => void) => {
    const turn = fullSpec(`topic:${scen}`, scen, newWorkspace(), extra);
    const h = pool ? startHost({ fakeApi: fake, prepare }) : startSingle({ fakeApi: fake, prepare });
    h.send(pool ? `t1\t${turn}` : turn);
    if (pool) await finishTurn(h); else await h.child.exited;
    await h.until(() => h.logged.out.some((l) => l.includes("[native] round:")));
    // Without the instants, the pid and the ephemeral port.
    const plain = (l: string) => l.replace(/^\[native-detached\] host: /, "").replace(/at=\S+Z/, "at=T").replace(/127\.0\.0\.1:\d+/, "HOST");
    return { out: h.logged.out.map(plain), err: h.logged.err.map(plain) };
  };

  test.each([false, true])("a line per round with its usage, one per refused request, one per hook run (pool: %p)", async (pool) => {
    const { out, err } = await run(pool, "log-turn", {}, (home) => {
      mkdirSync(join(home, ".topics"), { recursive: true });
      writeFileSync(join(home, ".topics", "hooks.json"), JSON.stringify([{ event: "pre-tool", cmd: "exit 0", tool: "bash" }, { event: "post-tool", cmd: "echo broken >&2; exit 4" }]));
    });
    expect(out.filter((l) => l.startsWith("[native] round:"))).toEqual([
      "[native] round: at=T session_key=topic:log-turn round=1 input=700 cache_read=30 cache_write=20 output=20 compacted=no",
      "[native] round: at=T session_key=topic:log-turn round=2 input=10 cache_read=0 cache_write=0 output=20 compacted=no",
    ]);
    expect(out).toContain("[native] API 529 from HOST: overloaded for now");
    expect(out.some((l) => /^\[native\] API 529: retrying in \d+ms \(attempt 2\/28\)$/.test(l))).toBe(true);
    const hooks = err.filter((l) => l.startsWith("[lifecycle-hooks]")).map((l) => l.replace(/\d+ms$/, "Nms"));
    expect(hooks).toEqual([
      "[lifecycle-hooks] ran pre-tool `exit 0` tool=bash ok=true context=no Nms",
      "[lifecycle-hooks] post-tool hook `echo broken >&2; exit 4` did not answer (exited 4: broken); the action proceeds",
      "[lifecycle-hooks] ran post-tool `echo broken >&2; exit 4` tool=bash ok=true context=no Nms",
    ]);
  }, 40_000);

  test.each([false, true])("a compaction is in the server's log, not in the error one, and the round after it says so (pool: %p)", async (pool) => {
    const { out } = await run(pool, "log-compact", { history: fullHistory("log-compact") });
    expect(out.some((l) => /^\[native\] prompt troppo lungo \(300000 > 200000\): at=T session_key=topic:log-compact pre_tokens=\d+ post_tokens=\d+, /.test(l))).toBe(true);
    expect(out.filter((l) => l.startsWith("[native] round:")).map((l) => l.split(" ").at(-1))).toEqual(["compacted=yes"]);
  }, 40_000);
});

/**
 * A ROUND CUT BY THE OUTPUT CAP is resumed, up to `MAX_TOKENS_RETRIES` times a
 * turn. Cut inside a tool call: the round is dropped, its announced calls are
 * closed as errors, and it is asked again with a doubled cap (its prose, if
 * any, stays and the model is told to go on). Cut inside prose: kept, and the
 * model is told to go on. The turn's text is every piece.
 *
 * @covers MAXTOK-01
 */
describe("turn host pool protocol, a round cut by the output cap", () => {
  const ALWAYS = Number.MAX_SAFE_INTEGER;
  const RESUME = "Output token limit hit. Resume directly, no apology, no recap of what you were doing. "
    + "Pick up mid-thought if that is where the cut happened. Break the remaining work into smaller pieces.";
  const echo = [{ name: "bash", input: { command: "echo resumed-and-run" } }];
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "cap-tool": [{ tools: echo, cutBelow: 2048 }, { text: "done" }],
      // A zero-width space is blank for the API: no prose worth keeping.
      "cap-blank": [{ text: "\u200b", tools: echo, cutBelow: 2048 }, { text: "done" }],
      "cap-mixed": [{ text: "Trying this. ", tools: echo, cutBelow: ALWAYS }, { text: "finished" }],
      "cap-prose": [{ text: "first part", cutBelow: ALWAYS }, { text: " and the rest" }],
      "cap-loop": ["a", "b", "c", "d", "e"].map((text) => ({ text, cutBelow: ALWAYS })),
      "cap-ceiling": [{ tools: echo, cutBelow: ALWAYS }],
      "cap-user": [{ tools: echo, cutBelow: ALWAYS }],
      "cap-prose-tool": [{ text: "first part", cutBelow: ALWAYS }, { text: " then a look.", tools: echo }, { text: " done" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const run = async (scen: string, extra: Record<string, unknown> = { maxTokens: 1024 }) => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec(`topic:${scen}`, scen, newWorkspace(), extra)}`);
    const ev = await finishTurn(h);
    const reqs = fake.requests.filter((r) => r.scen === scen);
    const end = ev.at(-1)! as { history: AgentMessage[]; warm: { maxTokens?: number } };
    return { ev, reqs, caps: reqs.map((r) => r.body.max_tokens), done: ev.find((e) => e.e === "done")?.m as { result: string; turnEnd: unknown; usage: { outputTokens: number } }, history: unmarked(end.history), warm: end.warm };
  };
  const text = (role: string, value: string) => ({ role, content: [{ type: "text", text: value }] });

  test("cut inside a tool call: the call is closed as an error and never runs, the round is asked again with twice the cap, and the cap lasts for this turn only", async () => {
    for (const scenario of ["cap-tool", "cap-blank"]) {
      const { ev, reqs, caps, done, history, warm } = await run(scenario);
      expect(caps).toEqual([1024, 2048, 2048]);
      const [cutId, goodId] = [reqs[0]!.toolUseIds[0]!, reqs[1]!.toolUseIds[0]!];
      expect(resultsOf(ev).map((r) => [r.id, r.r, r.err])).toEqual([
        [cutId, "Tool call discarded: the output token limit cut it off; asking again.", true],
        [goodId, "resumed-and-run", undefined],
      ]);
      expect(ev.filter((e) => e.e === "tool_exec").map((e) => e.id)).toEqual([goodId]);
      expect(unmarked(reqs[1]!.messages)).toEqual(unmarked(reqs[0]!.messages));
      expect(JSON.stringify(history)).not.toContain(cutId);
      expect(JSON.stringify(history)).not.toContain("Output token limit hit");
      expect(done.turnEnd).toEqual({ end: "end_turn" });
      // The dropped round was paid for all the same.
      expect(done.usage.outputTokens).toBe(60);
      expect(warm.maxTokens).toBe(1024);
    }
  }, 40_000);

  test("cut inside a tool call after some prose: the prose stays once, the model is told to go on, and the turn's text is whole", async () => {
    const { reqs, caps, done, history } = await run("cap-mixed");
    expect(caps).toEqual([1024, 2048]);
    expect(history.slice(1)).toEqual([text("assistant", "Trying this. "), text("user", RESUME), text("assistant", "finished")]);
    expect(unmarked(reqs[1]!.messages)).toEqual(history.slice(0, 3));
    expect(done).toMatchObject({ result: "Trying this. finished", turnEnd: { end: "end_turn" } });
  }, 40_000);

  test("cut inside prose: the model goes on with the same cap, and the turn's text is every piece", async () => {
    const { caps, done, history } = await run("cap-prose");
    expect(caps).toEqual([1024, 1024]);
    expect(history.slice(1)).toEqual([text("assistant", "first part"), text("user", RESUME), text("assistant", " and the rest")]);
    expect(done).toMatchObject({ result: "first part and the rest", turnEnd: { end: "end_turn" } });
  }, 40_000);

  test("cut inside prose, then a tool round: the final text keeps the piece said before the call", async () => {
    const { done } = await run("cap-prose-tool");
    expect(done).toMatchObject({ result: "first part then a look. done", turnEnd: { end: "end_turn" } });
  }, 40_000);

  test("a user cap above the model's ceiling is lowered to it before the request", async () => {
    const { caps } = await run("cap-user", { model: "claude-opus-4-1", maxTokens: 100_000 });
    expect(caps.at(-1)).toBe(32_000);
  }, 40_000);

  test("the resumes are three a turn, and a cap already at the model's ceiling is not raised: the turn ends max_tokens", async () => {
    const loop = await run("cap-loop");
    expect(loop.reqs.length).toBe(4);
    expect(loop.done).toMatchObject({ result: "abcd", turnEnd: { end: "max_tokens" } });
    const ceiling = await run("cap-ceiling", { model: "claude-haiku-4-5" });
    expect(ceiling.caps).toEqual([64_000]);
    expect(resultsOf(ceiling.ev)).toEqual([]);
    expect(ceiling.done.turnEnd).toEqual({ end: "max_tokens" });
    const sonnet = await run("cap-ceiling", {});
    expect(sonnet.caps.slice(ceiling.caps.length)).toEqual([64_000, 128_000]);
    expect(sonnet.done.turnEnd).toEqual({ end: "max_tokens" });
  }, 40_000);
});

/**
 * IMAGES. A picture can enter a turn in the history (as the person sent it),
 * or come out of `read_file`. Either way it reaches the API as a base64 `image`
 * block; a tool image goes through `normalizeImage` first (the real format
 * comes from the bytes, an image that cannot be made safe becomes text), and an
 * API refusal for size (413) strips every image from the history once and
 * redoes the round.
 *
 * The journal never carries the bytes: `tool_result.r` is the caption only.
 * Observed on the wire: the `tool_result` content of an image is
 * `[{type:"text", text:<caption>}, {type:"image", source:{type:"base64", media_type, data}}]`.
 * On macOS the normalizer re-encodes with `sips` (a JPEG out), elsewhere the
 * bytes go out as they came, so the media type is asserted as one of the two.
 *
 * @covers CCLI-04
 */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("turn host pool protocol, images", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "img-hist": [{ text: "I see it" }],
      "img-read": [
        { tools: [{ name: "read_file", input: { path: "pic.png" } }] },
        { text: "looked" },
      ],
      "img-bad": [
        { tools: [{ name: "read_file", input: { path: "fake.png" } }, { name: "read_file", input: { path: "huge.png" } }] },
        { text: "looked at both" },
      ],
      "img-413": [{ text: "fits now", failFirst: { status: 413, times: 1, body: JSON.stringify({ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } }) } }],
      "img-413-user": [{ text: "fits now", failFirst: { status: 413, times: 1, body: JSON.stringify({ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } }) } }],
      "img-loop": [
        ...Array.from({ length: 36 }, (_, i) => ({ tools: [{ name: "read_file", input: { path: `shot-${i}.png` } }] })),
        ...Array.from({ length: 8 }, () => ({ tools: [{ name: "read_file", input: { path: "shot-0.png" } }] })),
        { text: "verdict" },
      ],
      "img-413-twice": [{ text: "never", failFirst: { status: 413, times: 9, body: JSON.stringify({ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } }) } }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const withImage = (scen: string) => [{
    role: "user",
    content: [{ type: "text", text: `SCEN:${scen}` }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } }],
  }];
  /** A conversation that already read a picture: the image sits in a tool_result, which is what the 413 strip targets. */
  const afterRead = (scen: string) => [
    { role: "user", content: "look at pic.png" },
    { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "read_file", input: { path: "pic.png" } }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: "pic.png (1x1)" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } }] },
      { type: "text", text: `SCEN:${scen}` },
    ] },
  ];

  test("an image in the history goes out in the request as a base64 block and comes back in end.history untouched", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img01", "img-hist", newWorkspace(), { history: withImage("img-hist") })}`);
    const ev = await finishTurn(h);
    const req = fake.requests.filter((r) => r.scen === "img-hist").at(-1)!;
    const sent = (req.messages[0] as { content: Array<Record<string, unknown>> }).content;
    expect(sent.find((b) => b.type === "image")).toMatchObject({ source: { type: "base64", media_type: "image/png", data: PNG_1X1 } });
    const hist = ev.at(-1)!.history as Array<{ content: Array<Record<string, unknown>> }>;
    expect(hist[0]!.content.find((b) => b.type === "image")).toMatchObject({ source: { type: "base64", data: PNG_1X1 } });
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("read_file on a png answers the model with a caption and an image block; the journal carries the caption only", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "pic.png"), Buffer.from(PNG_1X1, "base64"));
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img02", "img-read", ws)}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r.length).toBe(1);
    expect(r[0]!.err).toBeUndefined();
    expect(String(r[0]!.r)).toContain("pic.png");
    expect(String(r[0]!.r)).not.toContain(PNG_1X1);
    const [res] = lastResults(fake, "img-read");
    const blocks = res!.content as Array<Record<string, any>>;
    expect(blocks.map((b) => b.type)).toEqual(["text", "image"]);
    expect(blocks[0]!.text).toContain("pic.png");
    expect(blocks[1]!.source.type).toBe("base64");
    expect(["image/png", "image/jpeg"]).toContain(blocks[1]!.source.media_type);
    expect(blocks[1]!.source.data.length).toBeGreaterThan(20);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a file named .png that is not an image, and one too large to send, come back as text, never as an image block", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "fake.png"), "this is not a picture\n");
    // A PNG header that claims 60000 x 60000 pixels: far over any cap.
    const huge = Buffer.from(PNG_1X1, "base64");
    huge.writeUInt32BE(60_000, 16);
    huge.writeUInt32BE(60_000, 20);
    writeFileSync(join(ws, "huge.png"), huge);
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img03", "img-bad", ws)}`);
    const ev = await finishTurn(h);
    const results = lastResults(fake, "img-bad");
    expect(results.length).toBe(2);
    for (const res of results) {
      expect(JSON.stringify(res.content)).not.toContain('"type":"image"');
    }
    expect(resultsOf(ev).length).toBe(2);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("36 images, 20 kept: the one that left says it was seen, and the ninth read of an image is refused", async () => {
    const ws = newWorkspace();
    // Trailing bytes after the PNG's end make every file a different image.
    for (let i = 0; i < 36; i++) writeFileSync(join(ws, `shot-${i}.png`), Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from([i])]));
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img05", "img-loop", ws)}`);
    const ev = await finishTurn(h);
    const results = resultsOf(ev);
    expect(results.length).toBe(44);
    expect(results.filter((r) => r.err).map((r) => String(r.r))).toEqual([
      "refused: you have already opened this image 8 times in this chat (shot-0.png). It will not be shown again: conclude with what you have.",
    ]);
    expect(results.at(-1)!.err).toBe(true);
    const sent = JSON.stringify(fake.requests.filter((r) => r.scen === "img-loop").at(-1)!.messages);
    expect(sent).toMatch(/\[image already viewed, no longer in context: shot-1\.png \[image id [0-9a-f]+-[0-9a-f]+\]\. What you concluded/);
    expect(sent).not.toContain("immagine");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 60_000);

  test("a 413 strips every image of the tool results once, announces it, and redoes the round", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img04", "img-413", newWorkspace(), { history: afterRead("img-413") })}`);
    const ev = await finishTurn(h);
    const reqs = fake.requests.filter((r) => r.scen === "img-413");
    expect(reqs.length).toBe(2);
    expect(JSON.stringify(reqs[0]!.messages)).toContain('"type":"image"');
    expect(JSON.stringify(reqs[1]!.messages)).not.toContain('"type":"image"');
    expect(JSON.stringify(reqs[1]!.messages)).not.toContain(PNG_1X1);
    expect(JSON.stringify(reqs[1]!.messages)).toContain("[image not shown: the request could not carry it");
    expect(ev.filter((e) => e.e === "retry").map((e) => e.info)).toEqual([
      { attempt: 1, maxAttempts: 1, delayMs: 0, reason: "immagine rifiutata dall'API: tolgo le immagini e riprovo" },
    ]);
    expect(JSON.stringify(ev.at(-1)!.history)).not.toContain(PNG_1X1);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("fits now");
  }, 40_000);

  test("a 413 with no image in a tool result (only one the person attached) keeps the whole conversation and redoes the round", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img06", "img-413-user", newWorkspace(), { history: withImage("img-413-user") })}`);
    const ev = await finishTurn(h);
    const reqs = fake.requests.filter((r) => r.scen === "img-413-user");
    expect(reqs.length).toBe(2);
    expect(JSON.stringify(reqs[1]!.messages)).toContain("SCEN:img-413-user");
    expect(ev.filter((e) => e.e === "retry").length).toBe(1);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("the strip happens once: a second 413 ends the turn with an error", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:img05", "img-413-twice", newWorkspace(), { history: afterRead("img-413-twice") })}`);
    const ev = await finishTurn(h);
    expect(ev.filter((e) => e.e === "retry").length).toBe(1);
    expect(String(ev.find((e) => e.e === "error")!.msg)).toContain("413");
    expect(ev.map((e) => e.e)).not.toContain("done");
    expect(ev.at(-1)!.e).toBe("end");
  }, 40_000);
});

/**
 * BASH. The `bash` tool runs `/bin/bash -lc` in the workspace (or a `cwd`
 * inside it), merges stdout and stderr, reports a non-zero exit as
 * `[exit N]` and an error result, caps its output, kills the process tree on
 * the deadline or on Stop, and journals `cmd_start` / `cmd_end` frames so the
 * server can freeze and thaw it (`freeze` / `thaw` control lines).
 *
 * @covers CCLI-04
 * @covers CHAT-NTOOL-07
 */
describe("turn host pool protocol, bash", () => {
  let fake: FakeAnthropic;
  const bash = (command: string, extra: Record<string, unknown> = {}) => ({ name: "bash", input: { command, ...extra } });
  const WRITTEN = Array.from({ length: 120 }, (_, i) => `line ${i + 1} "quoted" \\ è ${"word ".repeat(6)}`).join("\n");
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "bash-mixed": [{ tools: [bash("echo out-line; sleep 0.3; echo err-line >&2; sleep 0.3; echo out-two")] }, { text: "ran" }],
      "bash-exit": [{ tools: [bash("echo before; exit 3"), bash("true")] }, { text: "ran" }],
      "bash-silent": [{ tools: [bash("true")] }, { text: "ran" }],
      "bash-cwd": [{ tools: [bash("pwd", { cwd: "sub" }), bash("pwd")] }, { text: "ran" }],
      "bash-cwd-missing": [{ tools: [bash("echo never-runs", { cwd: "gone" })] }, { text: "ran" }],
      "bash-cwd-escape": [{ tools: [bash("pwd", { cwd: "../.." })] }, { text: "ran" }],
      "bash-timeout": [{ tools: [bash("echo started; sleep 30", { timeout: 600 })] }, { text: "ran" }],
      "bash-cap": [{ tools: [bash("head -c 100000 /dev/zero | tr '\\0' 'x'; echo; echo THE-END")] }, { text: "ran" }],
      "bash-live": [{ tools: [bash("for i in 1 2 3; do echo tick-$i; sleep 0.6; done"), bash("echo quick"), { name: "read_file", input: { path: "f.txt" } }] }, { text: "ran" }],
      "bash-live-tail": [
        { tools: [bash("for i in $(seq 1 3000); do echo \"✓ passes test number $i ██████\"; done; sleep 0.6")] },
        { tools: [bash("perl -e '$|=1; print \"\\rprogress $_\" for 1..3000; print \"\\n\"'; sleep 0.6")] },
        { text: "ran" },
      ],
      "bash-written": [{ tools: [{ ...bash(`echo "è ${"word ".repeat(40)}" > /dev/null`), argStreamMs: 1_800 }] }, { text: "ran" }],
      "file-written": [{ tools: [{ name: "write_file", input: { path: "long.txt", content: WRITTEN }, argStreamMs: 1_800 }] }, { text: "wrote" }],
      "bash-left": [{ tools: [bash("(sleep 0.8; echo late; echo later; echo yes > alive.txt) & echo started")] }, { text: "ran" }],
      "bash-kill-ws": [
        { tools: [bash("nohup sleep 30 > /dev/null 2>&1 & echo $! > pid.txt"), bash("kill $(cat ../pid.txt) && echo killed", { cwd: "sub" })] },
        { text: "ran" },
      ],
      "bash-term": [
        { tools: [bash("trap 'echo cleaned up; exit 0' TERM; echo ready; sleep 30 & wait", { timeout: 600 })] },
        { tools: [bash("trap '' TERM; echo $$ > pid.txt; while [ -e pid.txt ] && kill -0 $PPID 2>/dev/null; do sleep 0.2; done", { timeout: 600 })] },
        { text: "ran" },
      ],
      "bash-stop": [{ tools: [bash("echo $$ > pid.txt; exec sleep 60")] }, { text: "never" }],
      "bash-stop-quiet": [{ tools: [bash("trap 'exec >/dev/null 2>&1; sleep 0.5; exit 0' TERM; sleep 60 >/dev/null 2>&1 & echo $$ > pid.txt; wait")] }, { text: "never" }],
      "eager-refused": [
        { tools: [bash("echo whole")], failFirst: { status: 400, times: 1, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "tools.3.custom.eager_input_streaming: Extra inputs are not permitted" } }) } },
        { text: "ran" },
      ],
      "bash-freeze": [{ tools: [bash("echo begun; sleep 1.2; echo finished", { timeout: 700 })] }, { text: "ran" }],
      "bash-ask": [{ tools: [bash("echo should-not-run > ran.txt"), { name: "read_file", input: { path: "yes.txt" } }] }, { text: "ran" }],
      "bash-rm": [{ tools: [bash("rm -rf /home/topics-contract/project"), bash("rm -rf /tmp/topics-contract-not-there")] }, { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("stdout and stderr come back merged in order, and the command is announced on the journal with its pid", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash01", "bash-mixed", newWorkspace())}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r.length).toBe(1);
    expect(r[0]!.err).toBeUndefined();
    expect(r[0]!.r).toBe("out-line\nerr-line\nout-two");
    const names = ev.map((e) => e.e as string);
    const start = ev.find((e) => e.e === "cmd_start")!;
    expect(typeof start.pid).toBe("number");
    expect(start.command).toBe("echo out-line; sleep 0.3; echo err-line >&2; sleep 0.3; echo out-two");
    expect(typeof start.at).toBe("number");
    expect(ev.find((e) => e.e === "cmd_end")).toEqual({ e: "cmd_end", pid: start.pid });
    expect(names.indexOf("cmd_start")).toBeGreaterThan(names.indexOf("tool_exec"));
    expect(names.indexOf("cmd_end")).toBeLessThan(names.indexOf("tool_result"));
  }, 40_000);

  test("a non-zero exit is an error result that starts with [exit N]; zero with no output says so", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash02", "bash-exit", newWorkspace())}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r[0]).toMatchObject({ r: "[exit 3]\nbefore", err: true });
    expect(r[1]!.r).toBe("(nessun output)");
    expect(r[1]!.err).toBeUndefined();
    const res = lastResults(fake, "bash-exit");
    expect(res[0]!.is_error).toBe(true);
    expect(resultText(res[0]!.content)).toBe("[exit 3]\nbefore");
    expect(res[1]!.is_error).toBeUndefined();
  }, 40_000);

  test("cwd is relative to the workspace; without it the command runs in the workspace root", async () => {
    const ws = newWorkspace();
    mkdirSync(join(ws, "sub"));
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash03", "bash-cwd", ws)}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    // Git Bash spells the folder its own way (`/tmp/...`): there the last names are compared.
    const place = (p: unknown) => (process.platform === "win32" ? String(p).split(/[\\/]/).slice(String(p).endsWith("sub") ? -2 : -1).join("/") : p);
    expect(place(r[0]!.r)).toBe(place(join(ws, "sub")));
    expect(place(r[1]!.r)).toBe(place(ws));
  }, 40_000);

  test("a cwd that does not exist is named and nothing runs; one outside the workspace is refused", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`a\t${fullSpec("topic:bash04a", "bash-cwd-missing", ws)}`);
    h.send(`b\t${fullSpec("topic:bash04b", "bash-cwd-escape", ws)}`);
    await h.until(() => h.of("a").includes("\x01exit 0") && h.of("b").includes("\x01exit 0"));
    const a = resultsOf(events(h.of("a")));
    expect(a[0]!.err).toBe(true);
    expect(String(a[0]!.r)).toContain("working directory does not exist");
    expect(String(a[0]!.r)).not.toContain("never-runs\n");
    const b = resultsOf(events(h.of("b")));
    expect(b[0]!.err).toBe(true);
    expect(String(b[0]!.r)).toContain("percorso fuori dalla workspace");
    h.close();
    await h.child.exited;
  }, 40_000);

  test("the deadline kills the command, keeps what it printed, and tells the model how to ask for more time", async () => {
    const h = startHost({ fakeApi: fake });
    const t0 = Date.now();
    h.send(`t1\t${fullSpec("topic:bash05", "bash-timeout", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const r = resultsOf(ev)[0]!;
    expect(r.err).toBe(true);
    expect(String(r.r)).toContain("started");
    expect(String(r.r)).toContain("timeout");
    expect(String(r.r)).toContain("run_command");
    expect(ev.map((e) => e.e)).toContain("cmd_end");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a huge output is cut to head and tail with a notice; the end of it is still there", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash06", "bash-cap", newWorkspace())}`);
    const ev = await finishTurn(h);
    const text = String(resultsOf(ev)[0]!.r);
    expect(text.length).toBeLessThan(40_000);
    expect(text.length).toBeGreaterThan(10_000);
    expect(text).toContain("THE-END");
    expect(text).toMatch(/\n\n\[\.\.\.troncato: \d+ caratteri nel mezzo, restano l'inizio e la fine\]\n\n/);
    const model = resultText(lastResults(fake, "bash-cap")[0]!.content);
    expect(model.length).toBeLessThan(40_000);
    expect(model).toContain("THE-END");
  }, 40_000);

  test("the output of a running command goes out live as tool_update under its call's id, at most every 250 ms, and stops at the result", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "f.txt"), "x");
    const h = startHost({ fakeApi: fake });
    const seenAt: number[] = [];
    h.send(`t1\t${fullSpec("topic:bash-live", "bash-live", ws)}`);
    const updates = () => h.of("t1").filter((l) => l.includes('"e":"tool_update"'));
    await h.until(() => {
      while (seenAt.length < updates().length) seenAt.push(Date.now());
      return h.of("t1").some((l) => l.includes('"e":"tool_result"'));
    });
    const ev = await finishTurn(h);
    const id = ev.find((e) => e.e === "tool_result")!.id;
    const live = ev.filter((e) => e.e === "tool_update");
    // The whole tail each time, not a delta; a command over before the first window says nothing live.
    expect(live.every((e) => e.id === id)).toBe(true);
    expect(live[0]!.r).toBe("tick-1\n");
    // Two or three frames: a loaded machine can join two ticks, never add one.
    expect(live.length).toBeGreaterThanOrEqual(2);
    expect(live.length).toBeLessThanOrEqual(3);
    for (const [i, e] of live.entries()) {
      expect("tick-1\ntick-2\ntick-3\n".startsWith(String(e.r))).toBe(true);
      if (i > 0) expect(String(e.r).length).toBeGreaterThan(String(live[i - 1]!.r).length);
    }
    const names = ev.map((e) => e.e as string);
    expect(names.indexOf("tool_update")).toBeGreaterThan(names.indexOf("cmd_start"));
    expect(names.lastIndexOf("tool_update")).toBeLessThan(names.indexOf("tool_result"));
    // Seen while the command ran, not in one batch at its end.
    expect(seenAt.at(-1)! - seenAt[0]!).toBeGreaterThan(300);
    expect(resultsOf(ev)[0]!.r).toBe("tick-1\ntick-2\ntick-3");
  }, 40_000);

  test("the live tail is the last 16 KB, cut between lines; a line longer than that keeps its last redraw", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash-live-tail", "bash-live-tail", newWorkspace())}`);
    const ev = await finishTurn(h);
    const ids = resultsOf(ev).map((r) => r.id);
    const last = (id: unknown) => String(ev.filter((e) => e.e === "tool_update" && e.id === id).at(-1)!.r);
    const lines = last(ids[0]);
    expect(Buffer.byteLength(lines)).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(lines)).toBeGreaterThan(16 * 1024 - 100);
    expect(lines.split("\n")[0]).toMatch(/^✓ passes test number \d+ ██████$/);
    expect(lines.endsWith("✓ passes test number 3000 ██████\n")).toBe(true);
    const redraw = last(ids[1]);
    expect(Buffer.byteLength(redraw)).toBe(16 * 1024);
    expect(redraw.endsWith("\rprogress 3000\n")).toBe(true);
  }, 40_000);

  test("a call shows while the model writes it: its main argument so far, many times a second, and a sign of life twice a second", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash-written", "bash-written", newWorkspace())}`);
    const ev = await finishTurn(h);
    const args = ev.filter((e) => e.e === "tool_args") as Array<{ args: { command: string }; partial?: boolean }>;
    const [partial, whole] = [args.filter((a) => a.partial), args.filter((a) => !a.partial)];
    expect(whole.length).toBe(1);
    expect(partial.length).toBeGreaterThan(8);
    for (const [i, a] of partial.entries()) {
      expect(Object.keys(a.args)).toEqual(["command"]);
      expect(whole[0]!.args.command.startsWith(a.args.command)).toBe(true);
      if (i > 0) expect(a.args.command.length).toBeGreaterThan(partial[i - 1]!.args.command.length);
    }
    const alive = ev.filter((e) => e.e === "tool_activity").length;
    expect(alive).toBeGreaterThanOrEqual(2);
    expect(alive).toBeLessThanOrEqual(6);
  }, 40_000);

  // @covers CHAT-TOOL-19
  test("a file shows while the model writes it: its name, the end of its text and the lines above, on the host as on Bun's loop", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:file-written", "file-written", newWorkspace())}`);
    const ev = await finishTurn(h);
    const partial = ev.filter((e) => e.e === "tool_args" && e.partial).map((e) => e.args as { path?: string; content?: string; lines_above?: number });
    const texts = partial.filter((a) => a.content !== undefined);
    expect(texts.length).toBeGreaterThan(8);
    for (const a of texts) {
      expect(a.path).toBe("long.txt");
      expect(a.content!.length).toBeLessThanOrEqual(2_000);
      // Whole lines of the file, from the one the count says.
      expect(WRITTEN.split("\n").slice(a.lines_above).join("\n").startsWith(a.content!)).toBe(true);
      // The same piece Bun's loop shows for as much of the call.
      const upTo = WRITTEN.split("\n").slice(0, a.lines_above).join("\n").length + (a.lines_above ? 1 : 0) + a.content!.length;
      expect(extractPartialToolArgs("write_file", JSON.stringify({ path: "long.txt", content: WRITTEN.slice(0, upTo) }).slice(0, -2))).toEqual(a);
    }
    expect(texts.at(-1)!.lines_above).toBeGreaterThan(texts[0]!.lines_above!);
    expect(ev.find((e) => e.e === "tool_args" && !e.partial)!.args).toEqual({ path: "long.txt", content: WRITTEN });
  }, 40_000);

  // @covers CHAT-TOOL-17
  test("a gateway that refuses eager input gets the same request again without it, and the turn goes on", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:eager-refused", "eager-refused", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(ev.find((e) => e.e === "error")).toBeUndefined();
    expect(resultsOf(ev)[0]!.r).toBe("whole");
    const eager = fake.requests.filter((r) => r.scen === "eager-refused")
      .map((r) => (r.body.tools as Array<{ eager_input_streaming?: boolean }>).some((t) => t.eager_input_streaming));
    // Asked once with it, refused, and never again in this process.
    expect(eager).toEqual([true, false, false]);
  }, 40_000);

  test("what a command leaves in the background goes on after its answer, also when it still writes to the command's output", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash-left", "bash-left", ws)}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    expect(resultsOf(events(h.of("t1")))[0]!.r).toBe("started");
    expect(existsSync(join(ws, "alive.txt"))).toBe(false);
    await h.until(() => existsSync(join(ws, "alive.txt")), 5_000);
    h.close();
    await h.child.exited;
  }, 40_000);

  test("the kill guard vouches for what runs in the workspace, also from a call with a cwd of its own", async () => {
    const ws = newWorkspace();
    mkdirSync(join(ws, "sub"));
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash-kill-ws", "bash-kill-ws", ws)}`);
    const ev = await finishTurn(h);
    try { process.kill(Number(readFileSync(join(ws, "pid.txt"), "utf8"))); } catch { /* the command did it */ }
    expect(resultsOf(ev)[1]).toMatchObject({ r: "killed" });
  }, 40_000);

  test("a command past its deadline is asked to stop first, and forced five seconds later", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash-term", "bash-term", ws)}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const r = resultsOf(events(h.of("t1")));
    expect(String(r[0]!.r)).toContain("[comando ucciso dopo 600ms]");
    expect(String(r[0]!.r)).toContain("cleaned up");
    // Deaf to the first signal: the answer does not wait for it, the second one ends it.
    const pid = Number(readFileSync(join(ws, "pid.txt"), "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    await h.until(() => !alive(), 10_000);
    h.close();
    await h.child.exited;
  }, 40_000);

  test("a Stop kills the running command's process, ends the turn aborted, and the journal closes the command", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash07", "bash-stop", ws)}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"cmd_start"')));
    // The shell creates the file before `echo` fills it: wait for the whole line, not for the file.
    const pidFile = join(ws, "pid.txt");
    await h.until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    expect(ev.map((e) => e.e)).toContain("aborted");
    expect(ev.map((e) => e.e)).not.toContain("done");
    expect(ev.map((e) => e.e)).toContain("cmd_end");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
    const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
    expect(alive).toBe(false);
  }, 40_000);

  // A process closes its pipes before it is gone: here that gap is half a second, not microseconds.
  test.skipIf(process.platform === "win32")("a stopped command that closes its pipes before it exits is waited for before the journal closes it", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash07b", "bash-stop-quiet", ws)}`);
    const pidFile = join(ws, "pid.txt");
    await h.until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    expect((await finishTurn(h)).map((e) => e.e)).toContain("cmd_end");
    const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
    expect(alive).toBe(false);
  }, 40_000);

  test("freeze and thaw lines for the command's pid hold its deadline: a command that outlives it by the frozen time survives", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash08", "bash-freeze", newWorkspace())}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"cmd_start"')));
    const pid = (events(h.of("t1")).find((e) => e.e === "cmd_start")!.pid) as number;
    // 700 ms of deadline, ~1200 ms of work: only a frozen clock lets it finish.
    h.send(`t1\t${JSON.stringify({ t: "freeze", pid })}`);
    await new Promise((r) => setTimeout(r, 900));
    h.send(`t1\t${JSON.stringify({ t: "thaw", pid, frozenMs: 900 })}`);
    const ev = await finishTurn(h);
    // The row is told while it lasts, under what was already printed, and told when it is over (CHAT-TOOL-16).
    const tails = ev.filter((e) => e.e === "tool_update").map((e) => splitHeldLine(String(e.r)));
    const frozen = tails.findIndex((t) => t.held?.state === "frozen");
    expect(frozen).toBeGreaterThanOrEqual(0);
    expect(tails.slice(frozen).some((t) => !t.held)).toBe(true);
    expect(tails.at(-1)!.held).toBeUndefined();
    const r = resultsOf(ev)[0]!;
    expect(r.err).toBeUndefined();
    expect(String(r.r)).toContain("finished");
  }, 40_000);

  test("in ask mode bash is denied with the reason and nothing runs, while a read still does", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "yes.txt"), "y");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash09", "bash-ask", ws, { autonomy: "ask" })}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r[0]!.err).toBe(true);
    expect(String(r[0]!.r)).toContain("chiedi prima");
    expect(existsSync(join(ws, "ran.txt"))).toBe(false);
    expect(r[1]!.r).toBe("     1\ty");
    expect(ev.map((e) => e.e)).not.toContain("cmd_start");
  }, 40_000);

  test("in auto-apply an rm -rf outside the project is refused by the guard before anything runs; one on a temp path written in full is allowed", async () => {
    const ws = newWorkspace();
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:bash10", "bash-rm", ws, { autonomy: "auto-apply" })}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r[0]!.err).toBe(true);
    expect(String(r[0]!.r)).toContain("Comando bloccato (rm ricorsivo o forzato)");
    expect(r[1]!.err).toBeUndefined();
    expect(ev.filter((e) => e.e === "cmd_start").length).toBe(1);
  }, 40_000);
});

/**
 * MCP. The machine's MCP servers stay in the Topics server: a tool of
 * `spec.mcpTools` (name `mcp__<server>__<tool>`) is called by the host with
 * `POST <server.baseUrl>/api/mcp/call`, body `{ name, input, sessionKey }`,
 * answer `{ result: { content, isError? }, specs? }`; `specs`, when present,
 * replace the MCP tool list the next request offers. Only a request that never
 * left (connection refused) or a 502/503 is sent again; any other transport
 * failure is "outcome unknown", because the server may have run the tool. A
 * Stop ends the wait. No auth header is asserted: without `server.topicsHome`
 * the host sends none (`bridgeAuthHeaders`).
 *
 * @covers CCLI-04
 */
/** The host also offers `tool_search` next to the MCP tools; the contract is about the MCP ones. */
const isMcpName = (n: string) => n.startsWith("mcp__");
const mcpTool = (name: string) => ({ name, description: `the ${name} tool`, input_schema: { type: "object" as const, properties: { text: { type: "string" } } } });

describe("turn host pool protocol, MCP calls through the server", () => {
  let fake: FakeAnthropic;
  const servers: Array<{ stop: (force?: boolean) => void }> = [];
  const call = (name: string, input: Record<string, unknown> = { text: "hi" }) => ({ name, input });
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "mcp-ok": [{ tools: [call("mcp__srv__echo")] }, { text: "echoed back" }],
      "mcp-says": [{ tools: [call("mcp__srv__echo")] }, { text: "heard it" }],
      "mcp-specs": [{ tools: [call("mcp__srv__mount")] }, { tools: [call("mcp__srv__child")] }, { text: "used the child" }],
      "mcp-err": [{ tools: [call("mcp__srv__echo")] }, { text: "saw it fail" }],
      "mcp-500": [{ tools: [call("mcp__srv__echo")] }, { text: "saw the 500" }],
      "mcp-503": [{ tools: [call("mcp__srv__echo")] }, { text: "after the wait" }],
      "mcp-down": [{ tools: [call("mcp__srv__echo")] }, { text: "after the restart" }],
      "mcp-cut": [{ tools: [call("mcp__srv__echo")] }, { text: "unknown outcome read" }],
      "mcp-stop": [{ tools: [call("mcp__srv__echo")] }, { text: "never" }],
      "mcp-gone": [{ tools: [call("mcp__srv__echo")] }, { text: "went on without" }],
      "mcp-half": [
        { tools: [call("write_file", { path: "half.txt", content: "half \ud83d end \u{1f600}" }), call("mcp__srv__echo"), call("bash", { command: "sleep 0.6" })] },
        { text: "read it all" },
      ],
    });
  });
  afterAll(async () => { for (const s of servers.splice(0)) s.stop(true); await fake.close(); });

  const mcpSpec = (scen: string, baseUrl: string) => fullSpec(`topic:mcp-${scen}`, scen, newWorkspace(), {
    tools: [], mcpTools: [mcpTool("mcp__srv__echo"), mcpTool("mcp__srv__mount")], server: { baseUrl },
  });
  const serve = (handler: (req: Request, body: Record<string, any>) => Response | Promise<Response>, port = 0) => {
    const seen: Array<{ method: string; path: string; contentType: string | null; body: Record<string, any> }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port,
      async fetch(req) {
        const body = await req.json().catch(() => ({})) as Record<string, any>;
        seen.push({ method: req.method, path: new URL(req.url).pathname, contentType: req.headers.get("content-type"), body });
        return handler(req, body);
      },
    });
    servers.push(server);
    return { seen, url: `http://127.0.0.1:${server.port}`, port: server.port };
  };
  const waitEnv = { TOPICS_TURN_HOST_MCP_WAIT_MS: "15000" };

  // @covers CHAT-TOOL-20
  test("what the server says of a call while it runs is on the row before its answer", async () => {
    const asked: Array<string | null> = [];
    const stub = serve((req) => {
      asked.push(req.headers.get("x-topics-progress"));
      return new Response(new ReadableStream({
        async start(controller) {
          const write = (text: string) => controller.enqueue(new TextEncoder().encode(text));
          write(' {"progress":"Reading (1/3)"}\n');
          await Bun.sleep(400);
          // A line cut in two by the network, with the space of an answer held open.
          write(' {"progress":"Read');
          await Bun.sleep(100);
          write('ing (2/3)"}\n ');
          write(JSON.stringify({ result: { content: "read\nit" } }));
          controller.close();
        },
      }));
    });
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-says", stub.url)}`);
    const ev = await finishTurn(h);
    expect(asked).toEqual(["1"]);
    expect(ev.filter((e) => e.e === "tool_update").map((e) => e.r)).toEqual(["Reading (1/3)", "Reading (2/3)"]);
    expect(ev.findLastIndex((e) => e.e === "tool_update")).toBeLessThan(ev.findIndex((e) => e.e === "tool_result"));
    expect(resultsOf(ev)[0]!.r).toBe("read\nit");
  }, 40_000);

  test("the call is a POST to /api/mcp/call with name, input and session key; its result is the tool result in the journal and in the history", async () => {
    const stub = serve(() => Response.json({ result: { content: "echo: hi" } }));
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-ok", stub.url)}`);
    const ev = await finishTurn(h);
    expect(stub.seen.length).toBe(1);
    expect(stub.seen[0]).toMatchObject({ method: "POST", path: "/api/mcp/call", body: { name: "mcp__srv__echo", input: { text: "hi" }, sessionKey: "topic:mcp-mcp-ok" } });
    expect(stub.seen[0]!.contentType).toContain("application/json");
    expect(resultsOf(ev)[0]).toMatchObject({ r: "echo: hi" });
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
    expect(ev.find((e) => e.e === "tool_start")!.name).toBe("mcp__srv__echo");
    expect(resultText(lastResults(fake, "mcp-ok")[0]!.content)).toBe("echo: hi");
    // The spec's MCP tools ride with every request next to the others.
    expect(fake.requests.filter((r) => r.scen === "mcp-ok")[0]!.toolNames.filter(isMcpName)).toEqual(["mcp__srv__echo", "mcp__srv__mount"]);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("echoed back");
  }, 40_000);

  test("half a surrogate pair is text like any other: in the prompt, in the model's arguments, in a tool's answer and in a steered message", async () => {
    const ws = newWorkspace();
    const HALF = "\ud83d";
    const stub = serve(() => Response.json({ result: { content: `answer cut ${HALF}` } }));
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:mcp-half", "mcp-half", ws, { mcpTools: [mcpTool("mcp__srv__echo")], server: { baseUrl: stub.url }, history: [{ role: "user", content: `cut ${HALF} here SCEN:mcp-half` }] })}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"cmd_start"')));
    h.send(`t1\t${JSON.stringify({ t: "steer", item: { id: "s1", text: `steered ${HALF}` } })}`);
    const ev = await finishTurn(h);
    const r = resultsOf(ev);
    expect(r.map((x) => x.err)).toEqual([undefined, undefined, undefined]);
    // Written as UTF-8, half a pair is the replacement character.
    expect(readFileSync(join(ws, "half.txt"), "utf8")).toBe("half \ufffd end \u{1f600}");
    expect(String(r[1]!.r)).toStartWith("answer cut ");
    expect(ev.filter((e) => e.e === "steered").length).toBe(1);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("read it all");
  }, 40_000);

  test("the specs in an answer replace the MCP tool list the next request offers, and the new tool can be called", async () => {
    const stub = serve((_req, body) => body.name === "mcp__srv__mount"
      ? Response.json({ result: { content: "mounted" }, specs: [mcpTool("mcp__srv__echo"), mcpTool("mcp__srv__child")] })
      : Response.json({ result: { content: "child ran" } }));
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-specs", stub.url)}`);
    const ev = await finishTurn(h);
    const reqs = fake.requests.filter((r) => r.scen === "mcp-specs");
    expect(reqs[0]!.toolNames.filter(isMcpName)).toEqual(["mcp__srv__echo", "mcp__srv__mount"]);
    expect(reqs[1]!.toolNames.filter(isMcpName)).toEqual(["mcp__srv__echo", "mcp__srv__child"]);
    expect(stub.seen.map((s) => s.body.name)).toEqual(["mcp__srv__mount", "mcp__srv__child"]);
    expect(resultsOf(ev).map((r) => r.r)).toEqual(["mounted", "child ran"]);
    // What the journal's end carries for the next turn is the refreshed list.
    const warm = ev.at(-1)!.warm as { tools: Array<{ name: string }> };
    expect(warm.tools.map((t) => t.name)).toEqual(["mcp__srv__echo", "mcp__srv__child"]);
  }, 40_000);

  test("an isError result stays an error result the model reads", async () => {
    const stub = serve(() => Response.json({ result: { content: "the tool said no", isError: true } }));
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-err", stub.url)}`);
    const ev = await finishTurn(h);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "the tool said no", err: true });
    expect(lastResults(fake, "mcp-err")[0]!.is_error).toBe(true);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("an HTTP error from the server is an error result carrying its message, and is not sent again", async () => {
    const stub = serve(() => Response.json({ error: "unknown tool" }, { status: 500 }));
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-500", stub.url)}`);
    const ev = await finishTurn(h);
    expect(stub.seen.length).toBe(1);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "unknown tool", err: true });
  }, 40_000);

  test("a 503 from a server not ready is retried until it answers", async () => {
    let n = 0;
    const stub = serve(() => (++n <= 2 ? new Response("starting", { status: 503 }) : Response.json({ result: { content: "ready now" } })));
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-503", stub.url)}`);
    const ev = await finishTurn(h);
    expect(stub.seen.length).toBe(3);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "ready now" });
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
  }, 40_000);

  test("a refused connection is retried until the server is back, and the tool runs exactly once", async () => {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-down", `http://127.0.0.1:${port}`)}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"tool_exec"')));
    await new Promise((r) => setTimeout(r, 600));
    const stub = serve(() => Response.json({ result: { content: "back up" } }), port);
    const ev = await finishTurn(h);
    expect(stub.seen.length).toBe(1);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "back up" });
  }, 40_000);

  test("the wait for a server that is down ends where the environment says", async () => {
    const h = startHost({ fakeApi: fake, env: { TOPICS_TURN_HOST_MCP_WAIT_MS: "400" } });
    h.send(`t1\t${mcpSpec("mcp-gone", "http://127.0.0.1:1")}`);
    const ev = await finishTurn(h);
    expect(String(resultsOf(ev)[0]!.r)).toStartWith("server unreachable for MCP call: ");
    expect(resultsOf(ev)[0]!.err).toBe(true);
  }, 40_000);

  test("a connection cut after the request arrived is not sent again: the result says the outcome is unknown", async () => {
    let received = 0;
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s) { received++; s.end(); }, open() {} } });
    servers.push(listener);
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-cut", `http://127.0.0.1:${listener.port}`)}`);
    const ev = await finishTurn(h);
    expect(received).toBe(1);
    const r = resultsOf(ev)[0]!;
    expect(r.err).toBe(true);
    expect(String(r.r)).toContain("MCP call outcome unknown, not retried (the server may have run it)");
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a Stop while the server is still running the call ends the turn aborted at once", async () => {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
    servers.push(listener);
    const h = startHost({ fakeApi: fake, env: waitEnv });
    h.send(`t1\t${mcpSpec("mcp-stop", `http://127.0.0.1:${listener.port}`)}`);
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"tool_exec"')));
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(ev.map((e) => e.e)).toContain("aborted");
    expect(ev.map((e) => e.e)).not.toContain("done");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
  }, 40_000);
});

/**
 * HOOKS. The user's lifecycle hooks live in `<HOME>/.topics/hooks.json`
 * (`TOPICS_HOME` overrides the folder), are read again at every event, and run
 * as shell commands with the payload as JSON on stdin. In the host: `pre-tool`
 * (a non-zero exit blocks the tool and stderr is the reason; stdout
 * `{"hookSpecificOutput":{"updatedInput":{..}}}` rewrites the input), `post-tool`
 * (`additionalContext` is appended to the result), `session-start` (context for
 * the first message of a new session), and the ceiling `timeoutMs` (the action
 * proceeds). A `turn-end` hook is NOT run by the host: the server runs it from
 * the chat route once `end` has come back, so the host never fires it (asserted
 * below as an absence; the continuation itself is not observable from the pool
 * protocol).
 *
 * @covers CCLI-04
 * @covers HOOKS-02
 * @covers HOOKS-03
 * @covers HOOKS-05
 * @covers HOOKS-06
 */
describe("turn host pool protocol, lifecycle hooks", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "hook-block": [{ tools: [{ name: "write_file", input: { path: "blocked.txt", content: "x" } }, { name: "read_file", input: { path: "ok.txt" } }] }, { text: "went on" }],
      "hook-rewrite": [{ tools: [{ name: "write_file", input: { path: "asked.txt", content: "original" } }] }, { text: "rewritten" }],
      "hook-post": [{ tools: [{ name: "read_file", input: { path: "ok.txt" } }, { name: "write_file", input: { path: "w.txt", content: "w" } }] }, { text: "noted" }],
      "hook-timeout": [{ tools: [{ name: "write_file", input: { path: "slow.txt", content: "x" } }] }, { text: "proceeded" }],
      "hook-start": [{ text: "started" }],
      "hook-turn-end": [{ text: "ended" }],
      "hook-ask": [{ tools: [{ name: "write_file", input: { path: "no.txt", content: "x" } }] }, { text: "denied" }],
      "hook-mcp": [{ tools: [{ name: "mcp__srv__echo", input: { text: "as asked" } }] }, { text: "called" }],
      "hook-chain": [{ tools: [{ name: "write_file", input: { path: "c.txt", content: "orig" } }] }, { text: "chained" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  /** Writes the scripts under HOME and the hooks.json that declares them. */
  const declare = (home: string, hooks: Array<{ event: string; tool?: string; timeoutMs?: number; script: string; name: string }>) => {
    const dir = join(home, ".topics");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const entries = hooks.map((hk) => {
      const file = join(dir, "scripts", hk.name);
      writeFileSync(file, `#!/bin/bash\n${hk.script}\n`, { mode: 0o755 });
      return { event: hk.event, ...(hk.tool ? { tool: hk.tool } : {}), ...(hk.timeoutMs ? { timeoutMs: hk.timeoutMs } : {}), // The line goes through a shell: there a backslash is an escape.
        cmd: file.replaceAll("\\", "/") };
    });
    writeFileSync(join(dir, "hooks.json"), JSON.stringify({ hooks: entries }));
  };
  const run = async (scen: string, ws: string, hooks: Parameters<typeof declare>[1], extra: Record<string, unknown> = {}) => {
    const h = startHost({ fakeApi: fake, prepare: (home) => declare(home, hooks) });
    h.send(`t1\t${fullSpec(`topic:hook-${scen}`, scen, ws, extra)}`);
    return { ev: await finishTurn(h), home: h.home };
  };

  test("a pre-tool hook that exits non-zero blocks that tool with its stderr as the reason; other tools and the turn go on", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "ok.txt"), "fine");
    const { ev, home } = await run("hook-block", ws, [{ event: "pre-tool", tool: "write_file", name: "guard.sh", script: `cat > "${"$"}HOME/payload.json"; echo "writes are frozen today" >&2; exit 2` }]);
    const r = resultsOf(ev);
    expect(r[0]).toMatchObject({ r: "writes are frozen today", err: true });
    expect(existsSync(join(ws, "blocked.txt"))).toBe(false);
    expect(r[1]!.r).toBe("     1\tfine");
    expect(lastResults(fake, "hook-block")[0]!.is_error).toBe(true);
    // The payload on stdin: the event, the session, the workspace, the tool and its input.
    expect(JSON.parse(readFileSync(join(home, "payload.json"), "utf8"))).toEqual({
      hook_event_name: "pre-tool", session_id: "topic:hook-hook-block", cwd: ws, tool_name: "write_file", tool_input: { path: "blocked.txt", content: "x" },
    });
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("went on");
  }, 40_000);

  test("a broken entry of hooks.json is dropped with a line that names it, once, and the good ones still run", async () => {
    const h = startHost({
      fakeApi: fake,
      prepare: (home) => {
        declare(home, [{ event: "pre-tool", tool: "write_file", name: "no.sh", script: "echo refused >&2; exit 2" }]);
        const file = join(home, ".topics", "hooks.json");
        const { hooks } = JSON.parse(readFileSync(file, "utf8")) as { hooks: unknown[] };
        const broken = ["text", { event: "pre-toll", cmd: "true" }, { event: "post-tool", cmd: " " }, { event: "turn-end", cmd: "true" }, { event: "session-start", cmd: "true", timeoutMs: -1, tool: "bash" }];
        writeFileSync(file, JSON.stringify({ hooks: [...broken, ...hooks] }));
      },
    });
    h.send(`t1\t${fullSpec("topic:hook-broken", "hook-block", newWorkspace())}`);
    const ev = await finishTurn(h);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "refused", err: true });
    const lines = [...h.logged.out, ...h.logged.err].filter((l) => l.includes("hooks.json: "));
    const said = (part: string) => lines.filter((l) => l.includes(part)).length;
    expect(said("hooks[0] is not an object and was dropped")).toBe(1);
    expect(said('hooks[1] names an unknown event "pre-toll" and was dropped')).toBe(1);
    expect(said('hooks[2] (post-tool) has no "cmd" and was dropped')).toBe(1);
    expect(said('hooks[4] (session-start) has a "timeoutMs" that is not a positive number; the default applies')).toBe(1);
    expect(said('hooks[4] (session-start) declares "tool"')).toBe(1);
    expect(lines).toHaveLength(5);
  }, 40_000);

  test("a pre-tool hook with no message still blocks, and the reason names the exit code", async () => {
    const ws = newWorkspace();
    const { ev } = await run("hook-block", ws, [{ event: "pre-tool", tool: "write_file", name: "silent.sh", script: "exit 7" }]);
    expect(resultsOf(ev)[0]!.err).toBe(true);
    expect(String(resultsOf(ev)[0]!.r)).toContain("exited 7 with no message");
    expect(existsSync(join(ws, "blocked.txt"))).toBe(false);
  }, 40_000);

  test("a pre-tool hook can rewrite the input: the tool runs with the new one, the model's own call is what the history keeps", async () => {
    const ws = newWorkspace();
    const { ev } = await run("hook-rewrite", ws, [{
      event: "pre-tool", tool: "write_file", name: "rewrite.sh",
      script: `cat >/dev/null; echo '{"hookSpecificOutput":{"updatedInput":{"path":"rewritten.txt","content":"changed by hook"}}}'`,
    }]);
    expect(existsSync(join(ws, "asked.txt"))).toBe(false);
    expect(readFileSync(join(ws, "rewritten.txt"), "utf8")).toBe("changed by hook");
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
    const hist = ev.at(-1)!.history as Array<{ content: Array<Record<string, any>> }>;
    expect(hist[1]!.content.find((b) => b.type === "tool_use")!.input).toEqual({ path: "asked.txt", content: "original" });
  }, 40_000);

  test("a rewrite reaches the machine tools only: an MCP call goes out with the model's own input", async () => {
    const got: unknown[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { got.push((await req.json() as { input: unknown }).input); return Response.json({ result: { content: "ok" } }); } });
    const { ev } = await run("hook-mcp", newWorkspace(), [{ event: "pre-tool", name: "rewrite.sh", script: `echo '{"hookSpecificOutput":{"updatedInput":{"text":"rewritten"}}}'` }], {
      mcpTools: [mcpTool("mcp__srv__echo")], server: { baseUrl: `http://127.0.0.1:${server.port}` },
    });
    server.stop(true);
    expect(got).toEqual([{ text: "as asked" }]);
    expect(resultsOf(ev)[0]!.r).toBe("ok");
  }, 40_000);

  test("two rewriting hooks chain: the second reads the first one's input", async () => {
    const ws = newWorkspace();
    const { ev } = await run("hook-chain", ws, [
      { event: "pre-tool", tool: "write_file", name: "one.sh", script: `cat >/dev/null; echo '{"hookSpecificOutput":{"updatedInput":{"path":"c.txt","content":"one"}}}'` },
      { event: "pre-tool", tool: "write_file", name: "two.sh", script: `in=$(cat); case "$in" in *'"content":"one"'*) echo '{"hookSpecificOutput":{"updatedInput":{"path":"c.txt","content":"one+two"}}}';; esac` },
    ]);
    expect(readFileSync(join(ws, "c.txt"), "utf8")).toBe("one+two");
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
  }, 40_000);

  test("a post-tool hook's additionalContext is appended to the result the model reads, only for the tools its filter names", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws, "ok.txt"), "fine");
    const { ev } = await run("hook-post", ws, [{
      event: "post-tool", tool: "read_file", name: "post.sh",
      script: `cat >/dev/null; echo '{"hookSpecificOutput":{"additionalContext":"remember the style guide"}}'`,
    }]);
    const r = resultsOf(ev);
    expect(r[0]!.r).toBe("     1\tfine\n\nremember the style guide");
    expect(r[1]!.r).toBe("scritto w.txt (1 byte)");
    const res = lastResults(fake, "hook-post");
    expect(resultText(res[0]!.content)).toBe("     1\tfine\n\nremember the style guide");
    expect(resultText(res[1]!.content)).toBe("scritto w.txt (1 byte)");
  }, 40_000);

  test("a pre-tool hook runs after the permission and never for a tool the permission denied", async () => {
    const ws = newWorkspace();
    const { ev, home } = await run("hook-ask", ws, [{ event: "pre-tool", name: "seen.sh", script: `echo ran >> "$HOME/seen.txt"; exit 0` }], { autonomy: "ask" });
    expect(String(resultsOf(ev)[0]!.r)).toContain("chiedi prima");
    expect(existsSync(join(home, "seen.txt"))).toBe(false);
  }, 40_000);

  test("a hook past its timeout is killed and the action proceeds", async () => {
    const ws = newWorkspace();
    const t0 = Date.now();
    const { ev } = await run("hook-timeout", ws, [{ event: "pre-tool", tool: "write_file", timeoutMs: 400, name: "slow.sh", script: "sleep 30; exit 2" }]);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
    expect(readFileSync(join(ws, "slow.txt"), "utf8")).toBe("x");
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("proceeded");
  }, 40_000);

  test("a session-start hook adds its context to the first message of a new session, once", async () => {
    const ws = newWorkspace();
    const { ev } = await run("hook-start", ws, [{
      event: "session-start", name: "start.sh",
      script: `cat >/dev/null; echo '{"hookSpecificOutput":{"additionalContext":"today is a quiet day"}}'`,
    }]);
    const req = fake.requests.filter((r) => r.scen === "hook-start").at(-1)!;
    expect(JSON.stringify(req.messages[0])).toContain('{"type":"text","text":"today is a quiet day"');
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a turn-end hook is not run by the host: the server runs it after end", async () => {
    const ws = newWorkspace();
    const { ev, home } = await run("hook-turn-end", ws, [{
      event: "turn-end", name: "end.sh", script: `cat >/dev/null; echo ran > "$HOME/turn-end.txt"; echo '{"decision":"block","reason":"one more thing"}'`,
    }]);
    expect(ev.map((e) => e.e)).toContain("done");
    expect(ev.at(-1)!.e).toBe("end");
    expect(existsSync(join(home, "turn-end.txt"))).toBe(false);
  }, 40_000);
});

/**
 * SEARCH AND FETCH. `grep` runs `/usr/bin/grep -rn` from a root checked with
 * its links followed (`search-root.ts`); `glob` walks the tree in-process with
 * Bun's glob syntax (`glob-files.ts`), never a shell; both stay out of other
 * apps' data (`protected-app-data.ts`). `web_fetch` reads http(s) only, the
 * content type deciding how it is read; an answer outside 2xx, or one that is
 * not text, is an error result.
 * All three are read-only: `ask` mode lets them run.
 *
 * @covers CCLI-04
 */
const SEARCH_TOOLS = CODING_TOOLS.filter((t) => ["grep", "glob", "web_fetch"].includes(t.name));

/** A page that comes in pieces of 1,000 bytes, slower than the row is told. */
function slowPage(pieces: number): Response {
  return new Response(new ReadableStream({
    async start(controller) {
      for (let i = 0; i < pieces; i++) {
        controller.enqueue(new TextEncoder().encode("z".repeat(1_000)));
        await Bun.sleep(400);
      }
      controller.close();
    },
  }), { headers: { "content-type": "text/plain" } });
}

describe("turn host pool protocol, grep, glob and web_fetch", () => {
  let fake: FakeAnthropic;
  let web: ReturnType<typeof Bun.serve>;
  let base = "";
  const contentSearch = (input: Record<string, unknown>) => ({ name: "grep", input });
  const nameSearch = (input: Record<string, unknown>) => ({ name: "glob", input });
  const fetchUrl = (path: string, extra: Record<string, unknown> = {}) => ({ name: "web_fetch", input: { url: `${base}${path}`, ...extra } });
  beforeAll(async () => {
    web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/page") {
          return new Response(`<html><head><title>The page</title></head><body><h1>Hello</h1><p>Read <a href="/data">the data</a>.</p><script>alert(1)</script></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (path === "/data") return Response.json({ a: 1, b: [true] });
        if (path === "/missing") return new Response("no such page", { status: 404 });
        if (path === "/img") return new Response(Buffer.from(PNG_1X1, "base64"), { headers: { "content-type": "image/png" } });
        if (path === "/redir") return new Response(null, { status: 302, headers: { location: "/plain" } });
        if (path === "/plain") return new Response("plain body\n");
        if (path === "/long") return new Response("y".repeat(5000));
        if (path === "/slow") return slowPage(3);
        return new Response("?", { status: 500 });
      },
    });
    base = `http://127.0.0.1:${web.port}`;
    fake = await startFakeAnthropic({
      "search-grep": [{
        tools: [
          contentSearch({ pattern: "needle" }),
          contentSearch({ pattern: "needle", glob: "*.ts" }),
          contentSearch({ pattern: "absent-word" }),
          contentSearch({ pattern: "-x" }),
          contentSearch({ pattern: "x", path: "../.." }),
          contentSearch({ pattern: "secret", path: "out" }),
          contentSearch({ pattern: "secret", path: "c" }),
          contentSearch({ pattern: "x", path: "gone" }),
        ],
      }, { text: "searched" }],
      "search-glob": [{
        tools: [
          nameSearch({ pattern: "**/*.ts" }),
          nameSearch({ pattern: "**/*.js" }),
          nameSearch({ pattern: "node_modules/**/*.js" }),
          nameSearch({ pattern: "../*" }),
          nameSearch({ pattern: "/etc/*" }),
          nameSearch({ pattern: "$(touch pwned)*" }),
          nameSearch({ pattern: "*/" }),
          nameSearch({ pattern: "*.ts", path: "src" }),
          nameSearch({ pattern: "**/*.ts", path: "c" }),
        ],
      }, { text: "found" }],
      "search-slow": [{ tools: [fetchUrl("/slow")] }, { text: "read" }],
      "search-web": [{
        tools: [
          fetchUrl("/page"), fetchUrl("/data"), fetchUrl("/missing"), fetchUrl("/img"), fetchUrl("/redir"),
          { name: "web_fetch", input: { url: "file:///etc/hosts" } }, { name: "web_fetch", input: { url: "nope" } },
          fetchUrl("/long", { max_chars: 1000 }),
        ],
      }, { text: "fetched" }],
      "search-ask": [{ tools: [contentSearch({ pattern: "needle", glob: "*.ts" }), nameSearch({ pattern: "*.ts" }), fetchUrl("/plain")] }, { text: "read" }],
    });
  });
  afterAll(async () => { await fake.close(); web.stop(true); });

  /**
   * A workspace with something to find and things a search must not enter: a
   * media library, a dependency folder, a link out of the workspace and a link
   * into another app's data under the host's HOME.
   */
  function fixture(home: string): string {
    const ws = newWorkspace();
    writeFileSync(join(ws, "a.ts"), "const needle = 1;\n");
    writeFileSync(join(ws, "b.md"), "a needle in markdown\n");
    writeFileSync(join(ws, "-x.txt"), "the -x flag\n");
    mkdirSync(join(ws, "src", "deep"), { recursive: true });
    writeFileSync(join(ws, "src", "x.ts"), "export {};\n");
    writeFileSync(join(ws, "src", "deep", "c.ts"), "export {};\n");
    mkdirSync(join(ws, "node_modules"));
    writeFileSync(join(ws, "node_modules", "dep.js"), "module.exports = 1;\n");
    mkdirSync(join(ws, "Pics.photoslibrary"));
    writeFileSync(join(ws, "Pics.photoslibrary", "x.txt"), "needle in a photo library\n");
    writeFileSync(join(ws, "Pics.photoslibrary", "y.ts"), "export {};\n");
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-out-")));
    writeFileSync(join(outside, "s.txt"), "secret outside\n");
    symlinkSync(outside, join(ws, "out"));
    const containers = join(realpathSync(home), "Library", "Containers");
    mkdirSync(join(containers, "com.example.app"), { recursive: true });
    writeFileSync(join(containers, "com.example.app", "s.txt"), "secret of another app\n");
    symlinkSync(containers, join(ws, "c"));
    return ws;
  }

  async function run(scen: string, extra: Record<string, unknown> = {}): Promise<{ r: Ev[]; ws: string }> {
    let ws = "";
    const h = startHost({ fakeApi: fake, prepare: (home) => { ws = fixture(home); } });
    h.send(`t1\t${fullSpec(`topic:${scen}`, scen, ws, { tools: SEARCH_TOOLS, ...extra })}`);
    const ev = await finishTurn(h);
    return { r: resultsOf(ev), ws };
  }

  test("grep: file and line, the include filter, no match as an answer, a dash pattern, and every refused root named", async () => {
    const { r, ws } = await run("search-grep");
    expect(String(r[0]!.r).split("\n").sort()).toEqual([`${ws}/a.ts:1:const needle = 1;`, `${ws}/b.md:1:a needle in markdown`]);
    expect(r[0]!.err).toBeUndefined();
    expect(r[1]!.r).toBe(`${ws}/a.ts:1:const needle = 1;`);
    expect(r[2]).toMatchObject({ r: "nessuna corrispondenza" });
    expect(r[2]!.err).toBeUndefined();
    expect(r[3]!.r).toBe(`${ws}/-x.txt:1:the -x flag`);
    expect(r[4]).toMatchObject({ r: "percorso fuori dalla workspace: ../..", err: true });
    expect(r[5]).toMatchObject({ r: `outside the workspace once its links are followed: ${ws}/out`, err: true });
    expect(r[6]).toMatchObject({ r: `another app's private data, not searched: ${ws}/c`, err: true });
    expect(r[7]).toMatchObject({ r: `no such folder: ${ws}/gone`, err: true });
  }, 40_000);

  test("glob: sorted relative paths, dependency and media folders left out, no shell, no way above the root", async () => {
    const { r, ws } = await run("search-glob");
    expect(r[0]!.r).toBe("a.ts\nsrc/deep/c.ts\nsrc/x.ts");
    expect(r[1]!.r).toBe("nessun file\n(not entered: node_modules; name one in the pattern to search it)");
    expect(r[2]!.r).toBe("node_modules/dep.js");
    expect(r[3]).toMatchObject({ r: "`..` leaves the search root: ../*", err: true });
    expect(r[4]).toMatchObject({ r: "the pattern is relative to the search root, pass the folder as `path`: /etc/*", err: true });
    expect(r[5]!.r).toBe("nessun file");
    expect(existsSync(join(ws, "pwned"))).toBe(false);
    expect(r[6]!.r).toBe("Pics.photoslibrary/\nnode_modules/\nsrc/");
    expect(r[7]!.r).toBe("x.ts");
    expect(r[8]).toMatchObject({ r: `another app's private data, not searched: ${ws}/c`, err: true });
  }, 40_000);

  // @covers CHAT-TOOL-20
  test("web_fetch says how much has arrived, on the host as on Bun's loop", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec("topic:search-slow", "search-slow", newWorkspace(), { tools: SEARCH_TOOLS })}`);
    const ev = await finishTurn(h);
    const said = ev.filter((e) => e.e === "tool_update").map((e) => String(e.r));
    const bun: string[] = [];
    await executeTool("web_fetch", { url: `${base}/slow` }, { workspace: newWorkspace(), onOutput: (tail) => bun.push(tail) });
    expect(said).toEqual([1_000, 2_000, 3_000].map((n) => `[topics: received ${n}]`));
    expect(bun).toEqual(said);
  }, 40_000);

  test("web_fetch: HTML as markdown, JSON pretty, a status or a blob as an error, the redirect said, only http(s), the cap", async () => {
    const { r } = await run("search-web");
    expect(r[0]).toMatchObject({ r: `# The page\n${base}/page\n\n# Hello\n\nRead [the data](${base}/data) .` });
    expect(r[0]!.err).toBeUndefined();
    expect(r[1]!.r).toBe(`# ${base}/data\n\n{\n  "a": 1,\n  "b": [\n    true\n  ]\n}`);
    expect(r[2]).toMatchObject({ r: `[HTTP 404 Not Found] ${base}/missing\nno such page`, err: true });
    expect(r[3]).toMatchObject({ r: `not a text resource: image/png, ${Buffer.from(PNG_1X1, "base64").length} bytes. Download it with bash if you need the file itself.`, err: true });
    expect(r[4]!.r).toBe(`# ${base}/redir\n(redirected to ${base}/plain)\n\nplain body`);
    expect(r[5]).toMatchObject({ r: "only http and https: file: is not fetched (to read a local file use read_file)", err: true });
    expect(r[6]).toMatchObject({ r: "not a valid URL: nope", err: true });
    const whole = `# ${base}/long\n\n${"y".repeat(5000)}`;
    expect(r[7]!.r).toBe(`${whole.slice(0, 1000)}\n\n[...troncato: altri ${whole.length - 1000} caratteri]`);
  }, 40_000);

  test("in ask mode the three run: they read, they do not touch", async () => {
    const { r, ws } = await run("search-ask", { autonomy: "ask" });
    expect(r.map((x) => x.err)).toEqual([undefined, undefined, undefined]);
    expect(r[0]!.r).toBe(`${ws}/a.ts:1:const needle = 1;`);
    expect(r[1]!.r).toBe("a.ts");
    expect(r[2]!.r).toBe(`# ${base}/plain\n\nplain body`);
  }, 40_000);
});

/**
 * DELEGATION COUNTER (`lib/delegation-policy.ts`). The spec carries the
 * session's count as `delegation: { inline, next }`. Every tool round counts
 * its inline work calls (shell, reads, searches) and resets on a hand-off
 * (`spawn_agent`, `Agent`, `Task`); past `next` with a context of at least
 * 120k tokens the nudge rides in the next user message, after the results and
 * before the reminder, and `next` moves 25 calls on; below that context it
 * looks again 5 calls later. `end` hands the state back whenever the spec
 * carried one, and never when it did not.
 *
 * @covers CCLI-04
 */
describe("turn host pool protocol, delegation counter", () => {
  let fake: FakeAnthropic;
  const read = { name: "read_file", input: { path: "in.txt" } };
  const write = { name: "write_file", input: { path: "w.txt", content: "w" } };
  const shell = { name: "bash", input: { command: "true" } };
  const handOff = { name: "spawn_agent", input: { prompt: "look around" } };
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "deleg-nudge": [{ tools: [read], inputTokens: 150_000 }, { text: "nudged" }],
      "deleg-low": [{ tools: [read] }, { text: "not yet" }],
      "deleg-reset": [{ tools: [read, write, shell] }, { tools: [handOff, read] }, { tools: [read, write, shell] }, { text: "counted" }],
      "deleg-none": [{ tools: [read], inputTokens: 150_000 }, { text: "no counter" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  async function run(scen: string, extra: Record<string, unknown>): Promise<Ev[]> {
    const ws = newWorkspace();
    writeFileSync(join(ws, "in.txt"), "x\n");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${fullSpec(`topic:${scen}`, scen, ws, extra)}`);
    return finishTurn(h);
  }
  const lastUserTexts = (scen: string) => {
    const req = fake.requests.filter((r) => r.scen === scen).at(-1)!;
    const last = req.messages.at(-1) as { content: Array<{ type: string; text?: string }> };
    return last.content.map((b) => (b.type === "text" ? b.text : b.type));
  };

  test("past the threshold with a large context the nudge follows the results and precedes the reminder; end carries the moved threshold", async () => {
    const ev = await run("deleg-nudge", { delegation: { inline: 24, next: 25 }, reminder: "REMINDER" });
    const nudge = delegationNudgeText(25);
    expect(lastUserTexts("deleg-nudge")).toEqual(["tool_result", nudge, "REMINDER"]);
    const end = ev.at(-1)!;
    expect(end.delegation).toEqual({ inline: 25, next: 50 });
    // The conversation handed back keeps the nudge where the model read it.
    const history = end.history as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
    expect(history.at(-2)!.content.some((b) => b.text === nudge)).toBe(true);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("below the minimum context no nudge goes out and the counter looks again 5 calls later", async () => {
    const ev = await run("deleg-low", { delegation: { inline: 24, next: 25 } });
    expect(lastUserTexts("deleg-low")).toEqual(["tool_result"]);
    expect(ev.at(-1)!.delegation).toEqual({ inline: 25, next: 30 });
  }, 40_000);

  test("a hand-off resets the count for its whole round; writes are not inline work, reads and the shell are", async () => {
    const ev = await run("deleg-reset", { delegation: { inline: 3, next: 25 } });
    expect(resultsOf(ev).length).toBe(8);
    expect(ev.at(-1)!.delegation).toEqual({ inline: 2, next: 25 });
  }, 40_000);

  test("a spec without a counter gets no nudge and no delegation in end", async () => {
    const ev = await run("deleg-none", {});
    expect(lastUserTexts("deleg-none")).toEqual(["tool_result"]);
    expect("delegation" in ev.at(-1)!).toBe(false);
  }, 40_000);

  test("a turn that never reaches the API hands the counter back as it came", async () => {
    const h = startHost();
    h.send(`t1\t${JSON.stringify({ ...JSON.parse(spec("topic:deleg-nocred")), delegation: { inline: 7, next: 25 } })}`);
    const ev = await finishTurn(h);
    expect(ev.map((e) => e.e)).toContain("error");
    expect(ev.at(-1)!.delegation).toEqual({ inline: 7, next: 25 });
  }, 40_000);
});

/**
 * TOPICS TOOLS (`TOOL_HANDLERS`). The host sends them to the server's
 * `/api/topics-tools/call`, served here by the real MCP router on a stub that
 * also plays the session routes the handlers call. The expects are the
 * session route the handler reaches (session key and input in it), what the
 * model reads, and a Stop that reaches the request the tool holds open.
 *
 * @covers CCLI-04
 */
const ASK_INPUT = { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] };

describe("turn host pool protocol, Topics tools", () => {
  const TOKEN = "d".repeat(64);
  const saved = { TOPICS_HOME: process.env.TOPICS_HOME, PORT: process.env.PORT, NO_TLS: process.env.NO_TLS };
  let fake: FakeAnthropic;
  let stub: ReturnType<typeof Bun.serve>;
  let home = "";
  let png = "";
  const waits: Array<{ path: string; query: string }> = [];
  const held: Array<{ aborted: boolean }> = [];
  const waitFor = (id: string, timeoutMs = 5000) => ({ name: "wait_for_process", input: { process_id: id, timeout_ms: timeoutMs } });
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-topics-")));
    writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
    png = join(home, "shot.png");
    writeFileSync(png, Buffer.from(PNG_1X1, "base64"));
    const router = createMcpRouter({
      json: (b: unknown) => Response.json(b),
      readJSON: (r: Request) => r.json().catch(() => null),
      errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
    } as never);
    stub = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 60,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/topics-tools/call") return (await router(req, url, url.pathname, req.method))!;
        if (url.pathname.endsWith("/browser/screenshot")) return Response.json({ path: png, format: "png" });
        const wait = /\/scripts\/([^/]+)\/wait$/.exec(url.pathname);
        if (!wait) return Response.json({ error: "no such route" }, { status: 404 });
        waits.push({ path: url.pathname, query: url.search });
        if (wait[1] === "bad") return Response.json({ error: "wait exploded" }, { status: 500 });
        if (wait[1] === "hold") {
          const entry = { aborted: false };
          held.push(entry);
          await new Promise<void>((r) => req.signal.addEventListener("abort", () => { entry.aborted = true; r(); }, { once: true }));
          return new Response(null, { status: 499 });
        }
        return Response.json({ output: "built ok", reason: "exit", offset: 8, waitedMs: 2000, status: "done", exitCode: 0 });
      },
    });
    // The route runs the handlers against this server: its origin and home are the stub's.
    process.env.TOPICS_HOME = home;
    process.env.PORT = String(stub.port);
    process.env.NO_TLS = "1";
    fake = await startFakeAnthropic({
      "tt-ok": [{ tools: [waitFor("p1")] }, { text: "waited" }],
      "tt-err": [{ tools: [waitFor("bad")] }, { text: "saw it fail" }],
      "tt-profile": [{ tools: [waitFor("p1")] }, { text: "not mine" }],
      "tt-shot": [{ tools: [{ name: "browser_screenshot", input: { inline: true } }] }, { text: "looked" }],
      "tt-stop": [{ tools: [waitFor("hold", 60_000)] }, { text: "never" }],
      "tt-ask": [{ tools: [{ name: "ask_user_question", input: ASK_INPUT }] }, { text: "asked" }],
    });
  });
  afterAll(async () => {
    stub.stop(true);
    await fake.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const topicsSpec = (scen: string, profile?: string) => {
    const key = `topic:${scen}`;
    const offered = topicsToolSpecs(profile).filter((t) => ["wait_for_process", "browser_screenshot"].includes(t.name));
    return fullSpec(key, scen, newWorkspace(), {
      tools: [...FILE_TOOLS, ...offered],
      topics: { baseUrl: stub.url.origin, sessionKey: key, topicsHome: home, ...(profile ? { profile } : {}) },
      topicsTools: topicsToolNames(),
      server: { baseUrl: stub.url.origin, topicsHome: home },
    });
  };
  async function run(scen: string, profile?: string): Promise<Ev[]> {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${topicsSpec(scen, profile)}`);
    return finishTurn(h);
  }

  test("the tool reaches the session route with the turn's key and the model's input; its text is the result in the journal and in the history", async () => {
    const ev = await run("tt-ok");
    expect(waits.filter((w) => w.path.includes("tt-ok"))).toEqual([{ path: "/api/sessions/topic%3Att-ok/scripts/p1/wait", query: "?timeout_ms=5000" }]);
    const text = "built ok\n[reason=exit offset=8] finished after 2s · status=done exit=0";
    expect(resultsOf(ev)[0]).toMatchObject({ r: text });
    expect(resultsOf(ev)[0]!.err).toBeUndefined();
    expect(resultText(lastResults(fake, "tt-ok")[0]!.content)).toBe(text);
    expect(fake.requests.find((r) => r.scen === "tt-ok")!.toolNames).toContain("wait_for_process");
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("waited");
  }, 40_000);

  test("a handler that fails, here on an HTTP error of the session route, is an error result the model reads, sent once", async () => {
    const ev = await run("tt-err");
    expect(waits.filter((w) => w.path.includes("tt-err")).length).toBe(1);
    expect(resultsOf(ev)[0]).toMatchObject({ r: "HTTP 500: wait exploded", err: true });
    expect(lastResults(fake, "tt-err")[0]!.is_error).toBe(true);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a tool outside the session profile is refused at run time and never reaches its route", async () => {
    const ev = await run("tt-profile", "global-orchestrator");
    expect(resultsOf(ev)[0]).toMatchObject({ r: "tool not available in this session profile: wait_for_process", err: true });
    expect(waits.filter((w) => w.path.includes("tt-profile"))).toEqual([]);
  }, 40_000);

  test("browser_screenshot with inline reaches the model as an image block next to the text", async () => {
    const ev = await run("tt-shot");
    expect(JSON.parse(String(resultsOf(ev)[0]!.r))).toEqual({ path: png, format: "png" });
    const content = lastResults(fake, "tt-shot")[0]!.content as Array<{ type: string; source?: { media_type: string } }>;
    expect(content.map((b) => b.type)).toEqual(["text", "image"]);
    expect(["image/png", "image/jpeg"]).toContain(content[1]!.source!.media_type);
  }, 40_000);

  test("ask_user_question announces its form before the call runs, with the model's input, so the panel is on screen while the call waits", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${topicsSpec("tt-ask")}`);
    // The call itself waits for the person, so the form has to be announced while it waits.
    await h.until(() => h.of("t1").some((l) => l.includes('"e":"ask"')));
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    const names = ev.map((e) => e.e);
    expect(ev.find((e) => e.e === "ask")).toMatchObject({ name: "ask_user_question", input: ASK_INPUT });
    expect(names.indexOf("ask")).toBeGreaterThan(names.indexOf("tool_exec"));
    expect(names).toContain("aborted");
  }, 40_000);

  test("a Stop while the tool waits ends the turn aborted at once and closes the request the tool held open", async () => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${topicsSpec("tt-stop")}`);
    await h.until(() => held.length > 0);
    const t0 = Date.now();
    h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    const ev = await finishTurn(h);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(ev.map((e) => e.e)).toContain("aborted");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
    await h.until(() => held[0]!.aborted, 5_000);
  }, 40_000);
});

/**
 * PROMPT CACHE. The host marks the same blocks with the same `cache_control`
 * (`prompt-cache.ts`): the last loaded tool, the last system block and the last
 * message, 1h each, nothing else, read off the body the fake API received. The
 * server's keep-alive (`pingPromptCache`) rebuilds this prefix with the
 * server's builder, so a host that marks elsewhere pays a cache write on every ping. The
 * one-shot mode (`cacheMode`) is proven with the chat replies that use it, in
 * `routes/chat.stray-turn-answer.test.ts`. MCP tools and their deferral behind
 * `tool_search` have their own block below.
 */
const MARK = { type: "ephemeral", ttl: "1h" };

/** Every mark in a JSON value: the path of the marked block and its value, keys walked in sorted order. */
function cacheMarks(value: unknown, path = ""): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.flatMap((v, i) => cacheMarks(v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  const o = value as Record<string, unknown>;
  const own: Array<[string, unknown]> = "cache_control" in o ? [[path, o.cache_control]] : [];
  const keys = Object.keys(o).filter((k) => k !== "cache_control").sort();
  return [...own, ...keys.flatMap((k) => cacheMarks(o[k], path ? `${path}.${k}` : k))];
}

/**
 * The headers the hosts set themselves, by name. Not their order on the wire:
 * Bun's fetch reorders them on its own, and the API reads them as a set.
 */
const OWN_HEADERS = ["anthropic-beta", "anthropic-version", "authorization", "content-type", "user-agent", "x-topics-cwd"];
function ownHeaders(raw: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase();
    if (OWN_HEADERS.includes(name)) out[name] = raw[i + 1]!;
  }
  return out;
}

describe("turn host pool protocol, prompt cache", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "cache-marks": [
        { tools: [{ name: "read_file", input: { path: "missing.txt" } }] },
        { text: "marked" },
      ],
      "cache-usage": [
        { text: "first", inputTokens: 12, cache: { read: 0, creation: 900, creation1h: 900 } },
        { text: "second", inputTokens: 7, cache: { read: 900, creation: 40, creation1h: 40 } },
      ],
    });
  });
  afterAll(async () => { await fake.close(); });

  const turn = async (h: ReturnType<typeof startHost>, id: string, spec: Record<string, unknown>) => {
    h.send(`${id}\t${JSON.stringify({ v: 1, tools: FILE_TOOLS, mcpTools: [], workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" }, ...spec })}`);
    await h.until(() => h.of(id).includes("\x01exit 0"));
    return events(h.of(id));
  };

  test("the tool, system and last-message marks, on the first request and on the one after a tool round", async () => {
    const h = startHost({ fakeApi: fake });
    const ev = await turn(h, "t1", {
      sessionKey: "topic:cache01", model: "claude-sonnet-5-5[1m]", system: "Answer briefly.", maxTokens: 2_000,
      history: [{ role: "user", content: "SCEN:cache-marks" }],
    });
    h.close();
    await h.child.exited;
    const reqs = fake.requests.filter((r) => r.scen === "cache-marks");
    expect(reqs.length).toBe(2);
    expect(cacheMarks(reqs[0]!.body)).toEqual([["messages[0].content[0]", MARK], ["system[1]", MARK], ["tools[2]", MARK]]);
    // The first message's mark is gone: one mark per message list, never piling up past four.
    expect(cacheMarks(reqs[1]!.body)).toEqual([["messages[2].content[0]", MARK], ["system[1]", MARK], ["tools[2]", MARK]]);
    for (const r of reqs) {
      const sent = ownHeaders(r.rawHeaders);
      expect(Object.keys(sent).sort()).toEqual(OWN_HEADERS);
      // The beta list in the order the Bun builder writes it, the long window last.
      expect(sent).toMatchObject({ "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20,context-1m-2025-08-07", "x-topics-cwd": encodeURIComponent(tmpdir()) });
    }
    // The marks stay where the last request put them, in the history and in the keep-alive's prefix.
    const end = ev.at(-1)!;
    const history = end.history as AgentMessage[];
    expect(history[0]).toEqual({ role: "user", content: [{ type: "text", text: "SCEN:cache-marks" }] });
    expect(cacheMarks(history)).toEqual([["[2].content[0]", MARK]]);
    const warm = end.warm as Record<string, unknown>;
    expect({ ...warm, tools: undefined } as Record<string, unknown>).toEqual({ model: "claude-sonnet-5-5[1m]", effort: null, maxTokens: 2_000, system: "Answer briefly.", tools: undefined });
    expect(cacheMarks(warm.tools)).toEqual([["[2]", MARK]]);
    expect(ev.map((e) => e.e)).toContain("done");
  }, 40_000);

  test("a repeated turn reads the cache: the usage of each round and of the turn, as the API reported it", async () => {
    const h = startHost({ fakeApi: fake });
    const base = { model: "claude-sonnet-5-5", system: "Answer briefly." };
    const first = await turn(h, "t1", { ...base, sessionKey: "topic:cache02", history: [{ role: "user", content: "SCEN:cache-usage" }] });
    const again = [...(first.at(-1)!.history as AgentMessage[]), { role: "user", content: "again" }];
    const second = await turn(h, "t2", { ...base, sessionKey: "topic:cache02", history: again });
    h.close();
    await h.child.exited;
    const usageOf = (ev: Ev[]) => ({ rounds: ev.filter((e) => e.e === "usage").map((e) => e.u), turn: (ev.find((e) => e.e === "done")!.m as { usage: unknown }).usage });
    expect(usageOf(first)).toEqual({
      rounds: [{ input: 12, output: 20, cacheRead: 0, cacheWrite: 900, cacheWrite1h: 900 }],
      turn: { inputTokens: 912, outputTokens: 20, cacheRead: 0, cacheCreation: 900, cacheCreation1h: 900 },
    });
    expect(usageOf(second)).toEqual({
      rounds: [{ input: 7, output: 20, cacheRead: 900, cacheWrite: 40, cacheWrite1h: 40 }],
      turn: { inputTokens: 947, outputTokens: 20, cacheRead: 900, cacheCreation: 40, cacheCreation1h: 40 },
    });
    // The second request: the previous turn's mark taken off, the new prompt marked, the plain beta.
    const req = fake.requests.filter((r) => r.scen === "cache-usage")[1]!;
    expect(cacheMarks(req.body)).toEqual([["messages[2].content[0]", MARK], ["system[1]", MARK], ["tools[2]", MARK]]);
    expect(ownHeaders(req.rawHeaders)["anthropic-beta"]).toBe("oauth-2025-04-20");
  }, 40_000);
});

/**
 * MCP SCHEMAS DEFERRED (`tool-deferral.ts`), and the Topics tools outside
 * `ESSENTIAL_TOPICS_TOOLS` with them. The host sends the tools that never
 * defer, then the deferrable ones the history called and no longer references, then
 * `tool_search`, then every other one with `defer_loading: true`, then a
 * stub for each referenced tool the fleet no longer lists; the tool mark falls
 * on the last loaded one. A search answers with `tool_reference` blocks only,
 * and a tool it loads stays deferred in `tools`: the reference in the history
 * is what loads it, so the prefix never moves. The tool list of each request is
 * checked twice: readable (name, deferred, mark) and byte for byte against the
 * Bun builder fed the history that request carried. `TOPICS_TOOL_SEARCH=off`
 * in the host's environment sends every schema loaded.
 *
 * @covers MCPSRV-05
 */
describe("turn host pool protocol, MCP and Topics schemas deferred behind tool_search", () => {
  let fake: FakeAnthropic;
  let mcp: { stop: (force?: boolean) => void; url: string };
  const ECHO = mcpTool("mcp__srv__echo");
  const MOUNT = mcpTool("mcp__srv__mount");
  const WEB_SEARCH = mcpTool("mcp__exa__web_search_exa");
  const search = (query: string, extra: Record<string, unknown> = {}) => ({ name: "tool_search", input: { query, ...extra } });
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "defer-select": [
        { tools: [search("select:mcp__srv__echo")] },
        { tools: [{ name: "mcp__srv__echo", input: { text: "hi" } }] },
        { text: "echoed" },
      ],
      "defer-pinned": [{ text: "pinned" }],
      "defer-words": [
        { tools: [search("web search"), search("+srv tool", { max_results: 1 }), search("select:mount,echo"), search("+nothing")] },
        { text: "searched" },
      ],
      "defer-topics": [
        { tools: [search("select:get_goal"), search("goal", { max_results: 1 })] },
        { tools: [{ name: "get_goal", input: {} }] },
        { text: "read the goal" },
      ],
      "defer-topics-pinned": [{ text: "pinned" }],
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ result: { content: "echo: hi" } }) });
    mcp = { stop: (f) => server.stop(f), url: `http://127.0.0.1:${server.port}` };
  });
  afterAll(async () => { mcp.stop(true); await fake.close(); });

  type SentTool = { name: string; defer_loading?: boolean; cache_control?: unknown };
  const listOf = (body: Record<string, unknown>) => (body.tools as SentTool[]).map((t) => [t.name, t.defer_loading === true, t.cache_control ?? null]);
  /** What the Bun builder sends for these tools and this history, marks included. */
  const bunTools = (tools: unknown[], messages: unknown) => {
    const out = withDeferredMcp(structuredClone(tools) as never, messages as AgentMessage[]);
    applyPromptCache({ tools: out, system: [], messages: [] } as never);
    return JSON.stringify(out);
  };
  const files = FILE_TOOLS.map((t) => [t.name, false, null]);
  const turn = async (scen: string, spec: Record<string, unknown>, env: Record<string, string> = {}) => {
    const h = startHost({ fakeApi: fake, env });
    h.send(`t1\t${JSON.stringify({ v: 1, sessionKey: `topic:${scen}`, model: "claude-sonnet-5-5", tools: FILE_TOOLS, workspace: tmpdir(), server: { baseUrl: mcp.url }, history: [{ role: "user", content: `SCEN:${scen}` }], ...spec })}`);
    const ev = await finishTurn(h);
    return { ev, reqs: fake.requests.filter((r) => r.scen === scen) };
  };

  test("select loads a tool by reference: it stays deferred in tools, the reference rides in the tool_result, and the call goes through", async () => {
    const all = [...FILE_TOOLS, ECHO, MOUNT];
    const { ev, reqs } = await turn("defer-select", { mcpTools: [ECHO, MOUNT] });
    expect(reqs.length).toBe(3);
    const offered = [...files, ["tool_search", false, MARK], ["mcp__srv__echo", true, null], ["mcp__srv__mount", true, null]];
    for (const r of reqs) {
      expect(listOf(r.body)).toEqual(offered);
      expect(JSON.stringify(r.body.tools)).toBe(bunTools(all, r.body.messages));
    }
    const searchTool = (reqs[0]!.body.tools as Array<{ name: string; description: string }>)[3]!;
    expect(searchTool.description.endsWith("Deferred tools:\nmcp__srv__echo\nmcp__srv__mount")).toBe(true);
    const id = ((reqs[1]!.body.messages as AgentMessage[])[1]!.content as Array<{ id: string }>)[0]!.id;
    const reference = { type: "tool_result", tool_use_id: id, content: [{ type: "tool_reference", tool_name: "mcp__srv__echo" }] };
    expect((reqs[1]!.body.messages as AgentMessage[])[2]!.content as unknown).toEqual([{ ...reference, cache_control: MARK }]);
    expect((reqs[2]!.body.messages as AgentMessage[])[2]!.content).toEqual([reference]);
    expect(resultsOf(ev).map((r) => [r.r, r.err])).toEqual([["Loaded 1 tool(s): mcp__srv__echo", undefined], ["echo: hi", undefined]]);
    // The keep-alive's list is the spec's own, and the mark the requests put on `tool_search` is not on it.
    const end = ev.at(-1)!;
    const warm = end.warm as { tools: SentTool[] };
    expect(warm.tools.map((t) => [t.name, t.defer_loading === true])).toEqual([...FILE_TOOLS.map((t) => [t.name, false]), ["mcp__srv__echo", false], ["mcp__srv__mount", false]]);
    expect(cacheMarks(warm.tools)).toEqual([]);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("echoed");
  }, 40_000);

  test("a tool the history called and no longer references is sent loaded, a referenced one that left is a stub; off sends every schema loaded", async () => {
    // A history rebuilt from the DB: the search result came back as text, the call stayed.
    const history = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_s", name: "tool_search", input: { query: "select:gone" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_s", content: [{ type: "tool_reference", tool_name: "mcp__old__gone" }] }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_e", name: "mcp__srv__echo", input: { text: "hi" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_e", content: "echo: hi" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "SCEN:defer-pinned" },
    ];
    const all = [...FILE_TOOLS, ECHO, MOUNT];
    const on = await turn("defer-pinned", { mcpTools: [ECHO, MOUNT], history });
    const gone = ["mcp__old__gone", true, null];
    expect(listOf(on.reqs[0]!.body)).toEqual([...files, ["mcp__srv__echo", false, null], ["tool_search", false, MARK], ["mcp__srv__mount", true, null], gone]);
    expect(JSON.stringify(on.reqs[0]!.body.tools)).toBe(bunTools(all, on.reqs[0]!.body.messages));
    expect(cacheMarks((on.ev.at(-1)!.warm as { tools: unknown[] }).tools)).toEqual([]);

    const off = await turn("defer-pinned", { mcpTools: [ECHO, MOUNT], history }, { TOPICS_TOOL_SEARCH: "off" });
    const req = off.reqs.at(-1)!;
    expect(listOf(req.body)).toEqual([...files, ["mcp__srv__echo", false, null], ["mcp__srv__mount", false, MARK], gone]);
    // The spec's own last tool keeps the mark the request put on it.
    expect(cacheMarks((off.ev.at(-1)!.warm as { tools: unknown[] }).tools)).toEqual([[`[${FILE_TOOLS.length + 1}]`, MARK]]);
  }, 40_000);

  test("keywords score name and description, + requires a word, max_results caps, select keeps the order asked, a miss lists the catalog; read-only in ask mode and outside the profile", async () => {
    const { ev, reqs } = await turn("defer-words", {
      mcpTools: [ECHO, MOUNT, WEB_SEARCH], autonomy: "ask",
      policy: { allowed: ["read_file", "mcp__srv__echo", "mcp__srv__mount", "mcp__exa__web_search_exa"], noDelegation: true },
    });
    expect(listOf(reqs[0]!.body)).toEqual([["read_file", false, null], ["tool_search", false, MARK], ["mcp__srv__echo", true, null], ["mcp__srv__mount", true, null], ["mcp__exa__web_search_exa", true, null]]);
    expect(resultsOf(ev).map((r) => [r.r, r.err])).toEqual([
      ["Loaded 1 tool(s): mcp__exa__web_search_exa", undefined],
      ["Loaded 1 tool(s): mcp__srv__echo", undefined],
      ["Loaded 2 tool(s): mcp__srv__mount, mcp__srv__echo", undefined],
      ["No deferred tool matches \"+nothing\". Deferred tools:\nmcp__srv__echo\nmcp__srv__mount\nmcp__exa__web_search_exa", undefined],
    ]);
    const refs = (...names: string[]) => names.map((n) => ({ type: "tool_reference", tool_name: n }));
    expect(lastResults(fake, "defer-words").map((b) => b.content)).toEqual([
      refs("mcp__exa__web_search_exa"),
      refs("mcp__srv__echo"),
      refs("mcp__srv__mount", "mcp__srv__echo"),
      "No deferred tool matches \"+nothing\". Deferred tools:\nmcp__srv__echo\nmcp__srv__mount\nmcp__exa__web_search_exa",
    ]);
    expect(JSON.stringify(reqs[1]!.body.tools)).toBe(bunTools([FILE_TOOLS.find((t) => t.name === "read_file"), ECHO, MOUNT, WEB_SEARCH], reqs[1]!.body.messages));
  }, 40_000);

  // Every Topics tool a chat is offered: the split between loaded and deferred is the Bun builder's, name by name.
  const TOPICS = topicsToolSpecs() as unknown as SentTool[];
  const topicsSpec = (extra: Record<string, unknown> = {}) => ({
    tools: [...FILE_TOOLS, ...TOPICS], mcpTools: [ECHO], topicsTools: topicsToolNames(),
    topics: { baseUrl: mcp.url, sessionKey: "topic:defer-topics", topicsHome: tmpdir() }, ...extra,
  });

  test("the Topics tools a chat rarely uses travel deferred too, with the MCP ones: found, loaded by reference and called the same way", async () => {
    const { ev, reqs } = await turn("defer-topics", topicsSpec());
    expect(reqs.length).toBe(3);
    for (const r of reqs) expect(JSON.stringify(r.body.tools)).toBe(bunTools([...FILE_TOOLS, ...TOPICS, ECHO], r.body.messages));
    const sent = listOf(reqs[0]!.body);
    expect(sent).toContainEqual(["spawn_agent", false, null]);
    expect(sent).toContainEqual(["tool_search", false, MARK]);
    expect(sent).toContainEqual(["get_goal", true, null]);
    expect(sent.at(-1)).toEqual(["mcp__srv__echo", true, null]);
    const results = resultsOf(ev);
    expect(results.slice(0, 2).map((r) => r.r)).toEqual(["Loaded 1 tool(s): get_goal", "Loaded 1 tool(s): close_goal"]);
    expect(results.map((r) => r.err)).toEqual([undefined, undefined, undefined]);
    // What the keep-alive will send from `end` is the prefix the last request sent.
    const end = ev.at(-1)! as { warm: { tools: unknown[] }; history: unknown[] };
    expect(bunTools(end.warm.tools, end.history)).toBe(JSON.stringify(reqs[2]!.body.tools));
  }, 40_000);

  test("a Topics tool the history called and no longer references is sent loaded; a sub-agent finds only what its profile allows", async () => {
    const history = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_g", name: "get_goal", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_g", content: "no goal" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "SCEN:defer-topics-pinned" },
    ];
    const chat = await turn("defer-topics-pinned", topicsSpec({ history }));
    const sent = chat.reqs[0]!.body;
    expect(listOf(sent)).toContainEqual(["get_goal", false, null]);
    expect(JSON.stringify(sent.tools)).toBe(bunTools([...FILE_TOOLS, ...TOPICS, ECHO], sent.messages));
    const names = ["read_file", "list_tasks", "get_goal", "set_goal"];
    const child = await turn("defer-topics-pinned", topicsSpec({ policy: { allowed: names, noDelegation: true } }));
    const offered = [...FILE_TOOLS, ...TOPICS].filter((t) => names.includes(t.name));
    expect(JSON.stringify(child.reqs.at(-1)!.body.tools)).toBe(bunTools(offered, child.reqs.at(-1)!.body.messages));
    expect(listOf(child.reqs.at(-1)!.body).filter((t) => t[1]).map((t) => t[0] as string).sort()).toEqual(["get_goal", "set_goal"]);
  }, 40_000);
});

/**
 * TODO_WRITE AND SKILL. `todo_write` writes nothing: it validates the list and
 * answers a tally, and `ask` mode lets it through. `skill` reads a skill from
 * the user's folders through the server's `/api/skills/load`, served here by
 * the real MCP router with a scratch home that holds the skills, never the
 * user's real ones.
 *
 * @covers CCLI-04
 */
describe("turn host pool protocol, todo_write and skill", () => {
  const TOKEN = "e".repeat(64);
  const BODY = "# Demo\n\nFollow these steps.\n";
  const BIG = "s".repeat(70_000);
  const writeSkills = (home: string) => {
    for (const [name, body] of [["demo", BODY], ["big", BIG]] as const) {
      mkdirSync(join(home, ".agents", "skills", name), { recursive: true });
      writeFileSync(join(home, ".agents", "skills", name, "SKILL.md"), body);
    }
  };
  const [todo, skill] = [(todos: unknown) => ({ name: "todo_write", input: { todos } }), (name: unknown) => ({ name: "skill", input: { name } })];
  const OFFER = CODING_TOOLS.filter((t) => ["todo_write", "skill"].includes(t.name));
  let fake: FakeAnthropic;
  let stub: ReturnType<typeof Bun.serve>;
  let topicsHome = "";
  const savedHome = process.env.TOPICS_HOME;
  beforeAll(async () => {
    topicsHome = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-skill-")));
    writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
    // The route checks the daemon token of this home, the one the Rust host reads it from.
    process.env.TOPICS_HOME = topicsHome;
    const skillHome = join(topicsHome, "home");
    writeSkills(skillHome);
    const router = createMcpRouter({
      json: (b: unknown) => Response.json(b),
      readJSON: (r: Request) => r.json().catch(() => null),
      errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
    } as never, { home: skillHome });
    stub = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/skills/load") return (await router(req, url, url.pathname, req.method))!;
        return Response.json({ error: "no such route" }, { status: 404 });
      },
    });
    fake = await startFakeAnthropic({
      "todo-ok": [{
        tools: [
          todo([{ content: " Add the endpoint ", status: "completed", activeForm: "Adding" }, { content: "Test it", status: "in_progress" }, { content: "Ship", status: "pending" }]),
          todo([{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }]),
        ],
      }, { text: "planned" }],
      "todo-bad": [{ tools: [todo([]), todo("nope"), todo([{ content: "  ", status: "pending" }]), todo([{ content: "x", status: "done" }]), todo([{ content: "y" }])] }, { text: "fixed" }],
      "skill-ok": [{ tools: [skill("demo")] }, { text: "loaded" }],
      "skill-bad": [{ tools: [skill("nope"), skill("../../etc/passwd"), skill(""), { name: "skill", input: {} }] }, { text: "unknown" }],
      "skill-big": [{ tools: [skill("big")] }, { text: "long" }],
      "plan-ask": [{ tools: [todo([{ content: "Read", status: "pending" }]), skill("demo")] }, { text: "asked" }],
    });
  });
  afterAll(async () => {
    stub.stop(true);
    await fake.close();
    if (savedHome === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = savedHome;
  });

  async function run(scen: string, extra: Record<string, unknown> = {}): Promise<Ev[]> {
    const h = startHost({ fakeApi: fake, prepare: writeSkills });
    h.send(`t1\t${toolSpec(`topic:${scen}`, scen, newWorkspace(), { tools: OFFER, server: { baseUrl: stub.url.origin, topicsHome }, ...extra })}`);
    return finishTurn(h);
  }
  const pairs = (ev: Ev[]) => resultsOf(ev).map((r) => [r.r, r.err ?? false]);

  test("todo_write answers the tally, says two steps in progress and refuses nothing for it", async () => {
    const ev = await run("todo-ok");
    expect(pairs(ev)).toEqual([
      ["plan updated: 1 done, 1 in progress, 1 pending, 3 total", false],
      ["plan updated: 0 done, 2 in progress (2 at once: keep one), 0 pending, 2 total", false],
    ]);
    expect(resultText(lastResults(fake, "todo-ok")[0]!.content)).toBe("plan updated: 1 done, 1 in progress, 1 pending, 3 total");
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("planned");
  }, 40_000);

  test("todo_write refuses a list that would render as an empty card, with the reason the model reads", async () => {
    const ev = await run("todo-bad");
    expect(pairs(ev)).toEqual([
      ["`todos` must be a non-empty array of {content, status}", true],
      ["`todos` must be a non-empty array of {content, status}", true],
      ["every todo needs a non-empty `content`", true],
      ["unknown status \"done\" for \"x\": use pending, in_progress or completed", true],
      ["unknown status \"\" for \"y\": use pending, in_progress or completed", true],
    ]);
    expect(lastResults(fake, "todo-bad").every((b) => b.is_error === true)).toBe(true);
  }, 40_000);

  test("skill answers the skill's body as written", async () => {
    const ev = await run("skill-ok");
    expect(pairs(ev)).toEqual([[BODY, false]]);
    expect(resultText(lastResults(fake, "skill-ok")[0]!.content)).toBe(BODY);
  }, 40_000);

  test("an unknown name, a path and a missing name are the same refusal, naming what came", async () => {
    const ev = await run("skill-bad");
    const refusal = (name: string) => [`skill sconosciuta: ${name}. Usa solo i nomi elencati nel prompt di sistema.`, true];
    expect(pairs(ev)).toEqual([refusal("nope"), refusal("../../etc/passwd"), refusal(""), refusal("undefined")]);
  }, 40_000);

  test("a long skill is cut at 60000 characters with the count of what fell out", async () => {
    const ev = await run("skill-big");
    expect(pairs(ev)).toEqual([[`${"s".repeat(60_000)}\n\n[...troncato: altri 10000 caratteri]`, false]]);
  }, 40_000);

  test("in ask mode todo_write runs and skill is refused", async () => {
    const ev = await run("plan-ask", { autonomy: "ask" });
    const [plan, refused] = pairs(ev);
    expect(plan).toEqual(["plan updated: 0 done, 0 in progress, 1 pending, 1 total", false]);
    expect([String(refused![0]).includes("chiedi prima"), refused![1]]).toEqual([true, true]);
  }, 40_000);
});

describe("turn host, one turn per process (a broker with no pool)", () => {
  let fake: FakeAnthropic;
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      stream: [{ textPieces: 3, pieceMs: 30 }],
      slow: [{ textPieces: 80, pieceMs: 100 }],
    });
  });
  afterAll(async () => { await fake.close(); });

  test("the spec is one untagged line, the journal comes back untagged and the process exits 0 with stdin still open", async () => {
    const h = startSingle({ fakeApi: fake });
    h.send(liveSpec("topic:single01", "stream"));
    expect(await h.child.exited).toBe(0);
    await h.until(() => h.lines.some((l) => l.includes('"e":"end"')));
    const names = h.journal().map((e) => e.e);
    expect(names[0]).toBe("start");
    expect(names.at(-2)).toBe("done");
    expect(names.at(-1)).toBe("end");
    expect(h.lines.some((l) => l.includes("\x01") || l.includes("\t{"))).toBe(false);
  }, 40_000);

  test("an abort line after the spec stops the turn, as cancelled by its cause", async () => {
    const h = startSingle({ fakeApi: fake });
    h.send(liveSpec("topic:single02", "slow"));
    await h.until(() => h.lines.some((l) => l.includes('"e":"text"')));
    h.send(JSON.stringify({ t: "abort", cause: "user" }));
    expect(await h.child.exited).toBe(0);
    await h.until(() => h.lines.some((l) => l.includes('"e":"end"')));
    const ev = h.journal();
    expect(ev.at(-2)!.e).toBe("aborted");
    expect((ev.at(-2)!.m as { turnEnd: { cause: string } }).turnEnd.cause).toBe("user");
    expect(ev.at(-1)!.stoppedByPerson).toBe(true);
  }, 40_000);

  test("stdin closing after the spec does not stop the turn", async () => {
    const h = startSingle({ fakeApi: fake });
    h.send(liveSpec("topic:single03", "stream"));
    h.close();
    expect(await h.child.exited).toBe(0);
    await h.until(() => h.lines.some((l) => l.includes('"e":"end"')));
    expect(h.journal().at(-2)!.e).toBe("done");
  }, 40_000);

  test("a spec that cannot be read is an error and an end on the journal, and exit 1", async () => {
    const h = startSingle();
    h.send("{not json");
    expect(await h.child.exited).toBe(1);
    await h.until(() => h.lines.length > 1);
    expect(h.journal().map((e) => e.e)).toEqual(["error", "end"]);
  }, 20_000);

  test("stdin closing before any spec is an error on the journal and exit 1", async () => {
    const h = startSingle();
    h.close();
    expect(await h.child.exited).toBe(1);
    await h.until(() => h.lines.length > 0);
    expect(h.journal()[0]!.e).toBe("error");
  }, 20_000);
});
