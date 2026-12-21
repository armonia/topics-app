/**
 * CONTRACT of the turn host's pool protocol (card 735db2e7).
 *
 * Written before the Rust port: the same file runs against any host that speaks
 * the protocol of `turn-host.ts`. By default the host is the Bun one; set
 * `TOPICS_TURN_HOST_CMD` (a JSON array, e.g. `["target/release/turn-host","--pool"]`)
 * to run it against another. Every case uses a turn that needs no network: no
 * credential in an empty HOME, so the host answers `error` then `end`.
 *
 * @covers CCLI-04
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, realpathSync, statSync, mkdirSync, unlinkSync } from "node:fs";
import { compact, compactionThresholds, estimateChars, charsPerTokenFrom, COMPACT_AT, COMPACT_TO } from "./compaction";
import type { AgentMessage } from "./agent-loop";
import { CODING_TOOLS } from "./tools";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HOST_CMD: string[] = process.env.TOPICS_TURN_HOST_CMD
  ? JSON.parse(process.env.TOPICS_TURN_HOST_CMD)
  : ["bun", resolve(import.meta.dir, "turn-host.ts"), "--pool"];

function spec(key: string): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-4-5",
    history: [{ role: "user", content: "hi" }], tools: [], mcpTools: [],
    workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" },
  });
}

function startHost(opts: { fakeApi?: FakeAnthropic; env?: Record<string, string>; prepare?: (home: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "turn-host-contract-"));
  if (opts.fakeApi) installFakeAnthropic(home, opts.fakeApi.baseUrl);
  opts.prepare?.(home);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_)/.test(k)) env[k] = v;
  }
  const child = Bun.spawn(HOST_CMD, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...env, TOPICS_CREDENTIALS_KEYCHAIN: "0", ...opts.env, HOME: home } });
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf("\n")) !== -1) { lines.push(pending.slice(0, nl)); pending = pending.slice(nl + 1); }
      for (const w of waiters.splice(0)) w();
    }
    for (const w of waiters.splice(0)) w();
  })();
  const send = (line: string) => { child.stdin.write(line + "\n"); child.stdin.flush(); };
  const until = async (pred: () => boolean, ms = 20_000) => {
    const stop = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > stop) throw new Error(`timeout; lines so far: ${lines.join(" | ").slice(0, 600)}`);
      await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 100); });
    }
  };
  const of = (id: string) => lines.filter((l) => l.startsWith(`${id}\t`)).map((l) => l.slice(id.length + 1));
  return { child, home, lines, send, until, of, close: () => child.stdin.end() };
}

const events = (payloads: string[]) => payloads.filter((p) => !p.startsWith("\x01")).map((p) => JSON.parse(p) as Record<string, unknown>);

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
    expect(h.of("x")).toEqual([]);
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
    });
  });
  afterAll(async () => { await fake.close(); });

  const textOf = (ev: Array<Record<string, unknown>>) => ev.filter((e) => e.e === "text").map((e) => e.d as string).join("");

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
 * round: the same cases run against the Bun host and the Rust one. The turn
 * carries only the tools the Rust host runs (`RUST_TOOLS` in `detached-turn.ts`).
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
 * `compaction.ts` itself, so any host must compact exactly as the Bun one.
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
 * the Bun host marks the last block with `cache_control`, turning a string
 * content into one text block, and the Rust host does not mark (not ported).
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
      "compact-dead": [{ text: "never", failFirst: { status: 400, times: 9, body: TOO_LONG } }],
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
    // Close, not equal: the Bun host leaves its prompt-cache mark on the last tool
    // schema after the first request, so its later rounds count 48 more overhead
    // characters (the marks are not ported to Rust).
    const cal = end.calibration as { charsPerToken: number; calibrated: boolean };
    expect(cal.calibrated).toBe(true);
    expect(cal.charsPerToken).toBeCloseTo(charsPerTokenFrom(estimateChars(want.messages, OVERHEAD), 40_000), 2);
    expect((ev.find((e) => e.e === "done")!.m as { result: string }).result).toBe("fits now");
  }, 40_000);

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
    expect(statSync(credentialPath(h.home)).mode & 0o777).toBe(0o600);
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
