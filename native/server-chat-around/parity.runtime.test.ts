/**
 * @covers RUSTSRV-05
 * The runtime helpers in Rust held to what the Bun modules answered on the same
 * inputs (`parity.runtime.cases.json`).
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.runtime.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DRIVER, type Answer } from "./driver";
import { recordedCases } from "../recorded";
import { schemaOf } from "../chat-schema";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-runtime-")));
let driver: ReturnType<typeof startDriver>;
const roots: Record<string, string> = { root };
const recorded = recordedCases(import.meta.path, roots);

/**
 * The client of `driver.ts`, splitting answers on "\n" alone: `readline` also
 * splits on U+2028, which `JSON.stringify` writes raw and these cases carry.
 */
function startDriver() {
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  let buffer = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      waiting.shift()?.(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
  });
  return {
    ask(g: string, fn: string, ...args: unknown[]): Promise<Answer> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as Answer));
        child.stdin!.write(`${JSON.stringify({ g, fn, args })}\n`);
      });
    },
    stop: () => void child.stdin!.end(),
  };
}
beforeAll(() => {
  driver = startDriver();
});
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** What Rust answers to `fn(...args)`; an error fails the test. */
async function rust(fn: string, ...args: unknown[]): Promise<unknown> {
  const answer = await driver.ask("runtime", fn, ...args);
  if (answer.err !== undefined) throw new Error(answer.err);
  return answer.ok;
}

/** The recorded JSON of Bun and Rust's must be the same text, key order included. */
async function same(fn: string, ...args: unknown[]) {
  const bun = recorded.take(fn);
  const got = await rust(fn, ...args);
  expect(JSON.stringify(got ?? null), `${fn} ${JSON.stringify(args)}`).toBe(JSON.stringify(bun ?? null));
}

describe("quiescence", () => {
  const both = (name: string, input: unknown) => same("quiescence", name, input);

  test("the small rules over every combination", async () => {
    const bits = [false, true];
    for (const a of bits) for (const b of bits) {
      await both("turnSurvivesRestart", { providerReattaches: a, boardCard: b });
      for (const c of bits) for (const d of bits) {
        const args = { bridgeOn: a, brokerKeeps: b, nativeTurn: c, nativeDetached: d };
        await both("turnComesBack", args);
      }
    }
    for (const reattach of bits) for (const enabled of [undefined, false, true]) {
      await both("providerSurvivesRestart", { reattach, enabled: enabled ?? null });
    }
    for (const unrecoverable of [0, 2]) for (const everyTurnComesBack of bits) {
      const args = { unrecoverable, everyTurnComesBack, capMs: 60_000 };
      await both("chatGraceMs", args);
    }
    for (const chatsHolding of [0, 1]) await both("dispatchDoor", { chatsHolding });
  });

  test("who holds, with predicates that fail", async () => {
    const streams = [{ sessionKey: "a", survivesRestart: true, messageId: "1" }, { sessionKey: "b", survivesRestart: false, messageId: "2" }, { sessionKey: "c", survivesRestart: false, messageId: "3" }];
    await both("unadoptableStreams", streams);
    const turns = [{ taskId: "t1", sessionKey: "a" }, { taskId: "t2", sessionKey: "b" }, { taskId: "t3", sessionKey: "c" }];
    const waiting = { t1: true, t2: "throw" as const };
    await both("cardTurnsHoldingReload", { turns, waiting });
    const finished = { "1": true, "2": "throw" as const };
    await both("unfinishedStreams", { streams, finished });
    const waits = { a: true, b: "throw" as const };
    await both("splitOnPerson", { turns: ["a", "b", "c"], waits });
    const holders = { streamKeys: ["a", "card"], brokerOpenKeys: ["card", "b"], parkedKeys: ["c"], cardSessionKeys: ["card"] };
    await both("chatsHolding", holders);
    for (const zeroTurns of [false, true]) for (const lostWorkingChats of [undefined, 1]) {
      const args = { cards: 2, unadoptable: 3, workingChats: 5, zeroTurns, ...(lostWorkingChats === undefined ? {} : { lostWorkingChats }) };
      await both("unrecoverableHolders", args);
    }
  });

  test("the verdict", async () => {
    for (const busy of [null, "", "x"]) for (const unrecoverable of [0, 1]) for (const now of [0, 999, 1000, 5000]) {
      const args = { busy, unrecoverable, now, startedAt: 0, chatCapMs: 1000 };
      await both("quiescenceVerdict", args);
    }
  });

  test("the sentences", async () => {
    for (const cards of [0, 2]) for (const streamKeys of [[], ["a", "b"]]) for (const brokerOpenKeys of [[], ["c"]]) for (const askOpenKeys of [[], ["d"]]) {
      const args = { cards, streamKeys, brokerOpenKeys, askOpenKeys };
      await both("describeInFlight", args);
    }
    for (const waitedMs of [59_999, 60_000, 89_999, 90_000, 150_000, 4_599_000]) for (const holderName of [null, "", "  ", " Chat \u00a0"]) for (const holderKind of ["turn", "question"] as const) {
      const args = { waitedMs, noticeAfterMs: 60_000, busy: "1 chat", holderName, holderKind, waitId: "w1" };
      await both("reloadHeldNotice", args);
    }
  });
});

test("pty frames", async () => {
  const frames = [
    "", "   ", "hello", "\x1b[32mgoal\x1b[0m  \r\n", "\x1b[2J\x1b[H", "a \t\nb\t \n\n c ", "\x1b]0;title\x07text", "\x1b]8;;u\x1b\\link", "\x1b(B\x1bMx",
    "x  \u2028y \u2029z  ", "\ufeff\u00a0 pad \u3000", "tab\there", "\x1b[?25lspin ⠋", "é 🎉  ",
  ];
  for (const frame of frames) {
    await same("visibleSignature", frame);
    for (const prev of [null, "", "hello", "goal"]) await same("classifyFrame", prev, frame);
  }
  for (const ms of [null, -1, 0, 149, 150, 151, 499, 500]) {
    await same("isInputEcho", ms);
    await same("isInputEcho", ms, 200);
    await same("isResizeRepaint", ms);
    await same("isResizeRepaint", ms, 100);
  }
  for (let i = 0; i < 16; i++) {
    const s = { baseline: !!(i & 1), cosmetic: !!(i & 2), inputEcho: !!(i & 4), resizeEcho: !!(i & 8) };
    await same("countsAsActivity", s);
  }
});

test("soft timer and the judge's answer", async () => {
  for (const announced of [0, 2]) for (const executing of [0, 1]) for (const providerSignalsExecStart of [false, true]) {
    await same("toolsSuspendSoftTimer", announced, executing, providerSignalsExecStart);
  }
  for (const raw of [null, "", " \n", "alive", "STUCK.", "not alive, it looks stuck", "alivestuck", "alive_", "éalive", "stuckÉ", "\"Alive\"", "maybe"]) {
    await same("parseStallVerdict", raw);
  }
  for (const tail of ["", "line one\nline two", "è \u2028"]) await same("stallPrompt", tail);
});

type Holds = Record<string, unknown>;
test("the stall detector asks before it cuts", async () => {
  const fire = (now: number, holds: Holds) => ({ now, holds, do: "fire" });
  const scripts = [
    [fire(100, { human: true }), fire(200, { freeze: true, checks: true }), fire(300, { background: true }), fire(400, { subagent: true, tool: true }), fire(500, { tool: true }), fire(600, { checks: true }), fire(700, {})],
    [fire(100, { tail: "t", verdict: "alive" }), fire(200, { tail: "t", verdict: "stuck" }), fire(300, { tail: "t", verdict: "stuck" })],
    [fire(100, { tail: "t" }), fire(200, { tail: "t", verdict: "both alive stuck" })],
    [{ now: 90, holds: {}, do: "activity" }, fire(100, { tail: "t", verdict: "stuck" }), fire(190, { tail: "t", verdict: "stuck" })],
    [{ now: 10, holds: {}, do: "clear" }, fire(500, { tail: "t", verdict: "stuck" })],
  ];
  for (const steps of scripts) await same("stall", 100, steps);
});

test("human waits", async () => {
  const ops: Array<[string, string, number]> = [["open", "a", 100], ["open", "a", 500], ["open", "b", 200], ["close", "c", 300], ["close", "a", 700], ["close", "a", 900], ["close", "b", 50], ["open", "d", 1000], ["closeAll", "", 1500], ["closeAll", "", 9000]];
  await same("humanWait", ops);
});

test("idempotency cache", async () => {
  const ops: Array<[string, string, string | number, number?]> = [
    ["lookup", "a", 0], ["remember", "a", "1", 0], ["lookup", "a", 100], ["lookup", "a", 101], ["lookup", "a", 101],
    ["remember", "a", "1", 0], ["remember", "b", "2", 50], ["remember", "c", "3", 120], ["remember", "d", "4", 121], ["lookup", "b", 150], ["lookup", "b", 151],
  ];
  await same("idempotency", 100, 2, ops);
});

test("incremental JSONL reading", async () => {
  const at = (name: string) => join(root, name);
  const check = async (name: string) => same("scan", at(name));
  await check("missing.jsonl");
  await check(".");
  writeFileSync(at("one"), "");
  await check("one");
  writeFileSync(at("one"), "\n");
  await check("one");
  appendFileSync(at("one"), "a\nb\npart");
  await check("one");
  await check("one");
  const e = Buffer.from("é\n");
  appendFileSync(at("one"), e.subarray(0, 1));
  await check("one");
  appendFileSync(at("one"), e.subarray(1));
  await check("one");
  writeFileSync(at("one"), "short\n");
  await check("one");
  // Truncated to nothing, then longer than before: both keep the stale state.
  writeFileSync(at("one"), "");
  await check("one");
  writeFileSync(at("one"), "a much longer second life of this file\n");
  await check("one");
  writeFileSync(at("two"), "2\n");
  writeFileSync(at("three"), Buffer.from([0x33, 0xff, 0x0a, 0xc3]));
  await check("two");
  await check("three");
  await check("one");
});

test("adopted checkouts", async () => {
  const repo = join(root, "repo");
  const admin = join(repo, ".git", "worktrees", "wt1");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "commondir"), "../..\n");
  const sub = join(repo, ".git", "modules", "sub");
  mkdirSync(sub, { recursive: true });
  const empty = join(repo, ".git", "worktrees", "empty");
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(empty, "commondir"), "  \n");
  const self = join(root, "self");
  mkdirSync(join(self, ".git", "w"), { recursive: true });
  writeFileSync(join(self, ".git", "w", "commondir"), join(root, "gone", ".git"));
  const bodies = [
    `gitdir: ${admin}\n`, `gitdir:${admin}   \r\n`, `junk\ngitdir: ${admin}`, `gitdir:\n${admin}\n`, `gitdir: ${sub}\n`, `gitdir: ${empty}\n`,
    `gitdir: ${join(self, ".git", "w")}\n`, "gitdir:   \n", "gitdir:", "nothing", "gitdir: ../repo/.git/worktrees/wt1\n",
  ];
  for (const [i, body] of bodies.entries()) {
    const cwd = join(root, `wt-${i}`);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, ".git"), body);
    await same("adoptedCheckout", cwd);
  }
  for (const cwd of [repo, join(root, "nowhere")]) await same("adoptedCheckout", cwd);
});

test("project path from a chat", async () => {
  // Under /tmp, which the first pattern accepts.
  const base = realpathSync(mkdtempSync("/tmp/detect-parity-"));
  roots.detect = base;
  mkdirSync(join(base, "proj"), { recursive: true });
  mkdirSync(join(base, "home", "made"), { recursive: true });
  writeFileSync(join(base, "tool"), "x");
  const u = (content: string) => ({ role: "user", content });
  const cases = [
    [u(`work in ${base}/proj.`)], [u(`CD ${base}/proj)!`)], [u(`it lives at ${base}/tool`)], [u("open ~/made please")], [u("create ~/fresh")], [u("create ~/a/b/c")],
    [{ role: "assistant", content: `create ${base}/unborn` }], [u(`create ${base}/unborn`)], [u(`the project is ${base}/unborn/`)], [u("folder at /x")], [u("to /tmp/a")],
    [u(`dir\u00a0${base}/proj`)], [u(`ın ${base}/proj and in ${base}/nope`)], [u(`IN ${base.replace("/tmp/", "/TMP/")}/proj`)], [u("mkdir ~/x/../y/")], [],
    [u(`app in${base}/proj/../proj`)], [u(`from ${base}/èè`)],
  ];
  for (const messages of cases) await same("detectProjectPath", messages, join(base, "home"));
  rmSync(base, { recursive: true, force: true });
});

test("project references", async () => {
  const candidates = [
    { path: "/a/Pix" }, { path: "/b/other", name: "Pix" }, { path: "/c/z", slug: "pix" }, { path: "/a/Pix", slug: "pix" }, { path: "/d/my-app/", name: "My App", slug: "my-app" }, { path: "/e/x", name: "", slug: "" },
  ];
  for (const ref of ["", "  ", "pix", " Pix ", "PIX", "My App", "my-app", "z", "none", "x"]) await same("projectRef", ref, candidates);
});

test("terminal guards", async () => {
  for (const line of ['{"a":1}', "[1]", "null", "nope", "", "  3 "]) for (const throws of [false, true]) {
    const bun = recorded.take("bridge line");
    // The warning is throttled per key in Bun: only its first occurrence is compared.
    const got = (await rust("bridgeLine", line, throws)) as unknown[][];
    expect(got.filter((e) => e[0] === "handle")).toEqual(bun.handled);
    expect(got.some((e) => e[0] === "warn")).toBe(throws && bun.logged);
  }
  for (const [i, fails] of [false, true].entries()) for (const resumable of [false, true]) {
    const row = { id: `r${i}${resumable}`, resumable, exitCode: resumable ? 2 : null };
    await same("settleRow", row, fails);
  }
  await same("killChildren", ["k1", "k2", "k3"], ["k2"]);
});

test("channel recall: registered, owed, posted once", async () => {
  for (const value of [null, "", "  ", " bridge  --x\ty\n"]) await same("readRecallCommand", value);
  const schema = schemaOf("channel_recalls");
  const open = (name: string) => {
    const path = join(root, name);
    const db = new Database(path);
    for (const statement of schema) db.run(statement);
    db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, partial INTEGER, timestamp TEXT, sort_order INTEGER)");
    return { path, db };
  };
  const say = (db: Database, key: string, role: string, content: string, partial: number, at: string, order: number) =>
    db.run("INSERT INTO messages VALUES (?,?,?,?,?,?)", [key, role, content, partial, at, order]);
  const t = Date.UTC(2026, 0, 1);
  const fill = (db: Database) => {
    say(db, "s1", "assistant", "old answer", 0, "2025-01-01T00:00:00.000Z", 1);
    say(db, "s1", "assistant", "the answer", 0, "2026-01-02T00:00:00.000Z", 2);
    say(db, "s1", "assistant", "half", 1, "2026-01-02T00:00:00.000Z", 3);
    say(db, "s1", "assistant", "   ", 0, "2026-01-02T00:00:00.000Z", 4);
    say(db, "s1", "user", "no", 0, "2026-01-02T00:00:00.000Z", 5);
  };
  const ops = [
    ["register", "s1", { platform: "p1", channel: "c1" }, t], ["register", "s1", { platform: "p2", channel: "c2", thread: "th" }, t + 1],
    ["register", "s1", { platform: "", channel: "c" }, t], ["register", "s2", { platform: "p", channel: "c" }, t],
    ["register", "s1", { platform: "p3", channel: "c3" }, t + 2], ["register", "s1", { platform: "p1", channel: "c1" }, t + 3],
    ["deliver", "s1"], ["deliver", "s1"], ["deliver", "s2"], ["deliver", "none"], ["deliver", "s1"],
  ] as const;
  for (const [n, command] of [["bridge", "-v"], [] as string[]].entries()) {
    const codes = [1, 0, -99, 0, 0];
    const rs = open(`rs-${n}.db`);
    fill(rs.db);
    await same("recall", rs.path, command, codes, ops);
    const rows = (db: Database) => db.query("SELECT * FROM channel_recalls ORDER BY session_key, platform").all();
    expect(rows(rs.db)).toEqual(recorded.take("recall rows"));
  }
});

test("text of a transcript content", async () => {
  for (const content of ["s", 3, null, { a: 1 }, [], [{ type: "text", text: "a" }, { type: "image", text: "no" }, { type: "text" }, { type: "text", text: null }, { type: "text", text: 1.5 }, { type: "text", text: [1, null, {}] }, null]]) {
    await same("extractTextContent", content);
  }
});

const completion = (child: string, result: string, task = "do it") =>
  JSON.stringify({ message: { content: `[Internal task completion event]\nsession_key: agent:${child}\ntask: ${task}\n<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>${result}<<<END_UNTRUSTED_CHILD_RESULT>>>` } }) + "\n";

describe("sub-agent watcher", () => {
  const key = "topic:abc123";
  const topic = { id: "topic-abc123", sessionKey: key, name: "Chat", updatedAt: "x" };
  const stamp = Date.UTC(2026, 0, 1);

  /** The script Bun's watcher was run through, on Rust's: its answers next to the recorded ones. */
  async function script(wake: boolean, steps: (side: { dir: string; watch(): Promise<void>; poll(): Promise<void>; exit(info: Record<string, unknown>): Promise<void>; clock(ms: number): Promise<void>; runWake(): Promise<void> }) => Promise<void>) {
    const dir = mkdtempSync(join(root, "watch-"));
    const seen: string[] = [];
    await rust("watchNew", dir, topic, wake, stamp);
    const run = async (fn: string, ...args: unknown[]) => { seen.push(JSON.stringify(await rust(fn, ...args))); };
    await steps({
      dir,
      watch: () => run("watch", topic.id, key),
      poll: () => run("poll"),
      clock: (ms) => run("clock", stamp + ms),
      // What the exit report and the wake modules of Bun computed, handed to the fake port.
      exit: (info) => run("exit", { ...info, ...recorded.take("exit port") }),
      runWake: () => run("runWake"),
    });
    return [recorded.take("watcher") as string[], seen] as const;
  }

  test("reads only what is new, once per child, half lines rewound", async () => {
    const [bun, rs] = await script(false, async (s) => {
      const file = join(s.dir, "sess-topic-abc123.jsonl");
      writeFileSync(file, completionLine("old", "old result"));
      await s.watch();
      await s.watch();
      await s.poll();
      appendFileSync(file, completion("c1", "  done  ", "t".repeat(90)) + "junk\n\n null \n5\n" + completion("c1", "again"));
      await s.poll();
      const full = completion("c2", "whole é result", "");
      appendFileSync(file, Buffer.from(full).subarray(0, 40));
      await s.poll();
      appendFileSync(file, Buffer.from(full).subarray(40));
      await s.poll();
      appendFileSync(file, JSON.stringify({ content: [{ type: "text", text: "[Internal task completion event] no key, no result" }] }) + "\n");
      await s.poll();
      writeFileSync(file, completion("c3", "after truncation"));
      await s.poll();
      await s.clock(1001);
      await s.poll();
    });
    expect(rs).toEqual(bun);
    expect(bun.join("")).toContain("after truncation");
  });

  test("a file that appears later, found by its first line", async () => {
    const [bun, rs] = await script(false, async (s) => {
      await s.watch();
      await s.poll();
      writeFileSync(join(s.dir, "other-name.jsonl"), `{"k":"${key}"}\n` + completion("c1", "late"));
      await s.poll();
    });
    expect(rs).toEqual(bun);
    expect(bun.join("")).toContain("late");
  });

  const info = (over: Record<string, unknown> = {}) => ({
    parentSessionKey: key, childId: "ch1", name: "helper", exitCode: 0, outcome: { status: "completed", text: "x".repeat(120), partial: false }, ...over,
  });

  test("an exit without a wake is a row, once", async () => {
    const [bun, rs] = await script(false, async (s) => {
      await s.exit(info());
      await s.exit(info());
      await s.exit(info({ turn: 2, branch: "b1" }));
      await s.exit(info({ parentSessionKey: "term:1" }));
      await s.exit(info({ parentSessionKey: "topic:other", turn: 3 }));
    });
    expect(rs).toEqual(bun);
  });

  test("with a wake the row is written by the wake", async () => {
    const [bun, rs] = await script(true, async (s) => {
      await s.exit(info());
      await s.exit(info({ rowWritten: true }));
      await s.runWake();
    });
    expect(rs).toEqual(bun);
  });
});

const completionLine = completion;

test("the gateway stream", async () => {
  const bytes = (s: string | Buffer) => [...Buffer.from(s)];
  const data = (o: unknown) => bytes(`data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`);
  const delta = (d: unknown) => data({ choices: [{ delta: d }] });
  const done = data("[DONE]");
  const call = (over: Record<string, unknown>) => delta({ tool_calls: [{ id: "t1", function: { name: "read", arguments: '{"b":1,"1":2.50}' }, ...over }] });
  const split = Buffer.from(`\ufeffdata: ${JSON.stringify({ choices: [{ delta: { content: "è🎉" } }] })}\n`);
  const cases: Array<Record<string, unknown>> = [
    { chunks: [delta({ content: "a" }), delta({ content: "<thinking>t1" }), delta({ content: "t2</thinking>b" }), delta({ content: "" }), done] },
    { topicId: "tp", saveInterval: 2, chunks: [delta({ content: "a" }), delta({ content: "<thinking>x" }), delta({ content: "c" }), done] },
    { topicId: "tp", chunks: [done] },
    { chunks: [data({ error: { message: "  bad key " } }), done] },
    { chunks: [delta({ content: "part" }), data({ error: { message: "boom" } }), done] },
    { topicId: "tp", chunks: [delta({ content: "é🎉" }), call({}), call({ id: null, function: { name: "n" } }), delta({ tool_result: { id: "t1", result: "r" } }), delta({ tool_result: { id: "t1", status: "error" } }), delta({ tool_result: { id: "" } }), done] },
    { disconnected: true, chunks: [call({}), delta({ tool_result: { id: "t1" } }), done] },
    { chunks: [call({ function: { name: "n", arguments: "{bad" } }), delta({ tool_calls: [null] }), delta({ tool_calls: {} }), delta({ content: 5, tool_result: { id: "z" } }), data("{nope"), data("null"), data({ choices: {} }), bytes("event: x\n"), bytes("data:[DONE]\n"), done] },
    { chunks: [[...split.subarray(0, 5)], [...split.subarray(5, split.length - 6)], [...split.subarray(split.length - 6)]] },
    { chunks: [bytes("data: " + JSON.stringify({ choices: [{ delta: { content: "tail without newline" } }] }))] },
    { chunks: [delta({ content: "some" }), "!error", delta({ content: "never" })] },
    { chunks: ["!error"] },
    { disconnected: true, chunks: ["!error"] },
    { chunks: [delta({ content: "some" }), "!abort", delta({ content: "never" })] },
    { chunks: [] },
  ];
  for (const c of cases) await same("gateway", c);
});

test("the settings row has the fields of the Bun shape, in order", async () => {
  const fields = recorded.take("settings fields");
  expect(fields.length).toBeGreaterThan(50);
  await same("settingsKeys");
});
