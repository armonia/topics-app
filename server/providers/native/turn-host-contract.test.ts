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
import { mkdtempSync, existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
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

function startHost(opts: { fakeApi?: FakeAnthropic } = {}) {
  const home = mkdtempSync(join(tmpdir(), "turn-host-contract-"));
  if (opts.fakeApi) installFakeAnthropic(home, opts.fakeApi.baseUrl);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_)/.test(k)) env[k] = v;
  }
  const child = Bun.spawn(HOST_CMD, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...env, HOME: home } });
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
  return { child, lines, send, until, of, close: () => child.stdin.end() };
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
