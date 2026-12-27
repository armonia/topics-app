/**
 * The Rust free router against the Bun one, on the same inputs: both run here,
 * against the same fake endpoints on 127.0.0.1, with the same clock and the
 * table of the real migration. Every observation must be equal.
 *
 *   cargo build --release --manifest-path native/server-free-router/Cargo.toml
 *   bun test ./native/server-free-router/parity.test.ts
 *
 * The fetch error messages are those of the Bun in `.bun-version`: run it with
 * that one (1.4.5 words some of them differently).
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chainFor, FREE_CHANNELS } from "../../server/providers/free-router/channels";
import { readFreeCredentials, saveFreeCredentials } from "../../server/providers/free-router/key-store";
import { importFreeKeysFromKeychain, KEYCHAIN_SOURCES, NIM_ENV_FILE, readEnvFileValue, securityKeychainReader } from "../../server/providers/free-router/keychain-import";
import { createFreeRouter } from "../../server/providers/free-router/router";
import { createFreeUsageStore, extractUsage, freeUsageReport, neuronsEstimate, utcDay } from "../../server/providers/free-router/usage";
import { startDriver } from "./driver";

process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost,.invalid";

const migrations = join(import.meta.dir, "../../server/db/migrations");
const migration = readFileSync(join(migrations, readdirSync(migrations).find((n) => n.endsWith("-free-router-usage.sql"))!), "utf8");
const START = Date.parse("2026-12-07T10:00:00Z");

// --- fake endpoints ----------------------------------------------------------

/** What a fake endpoint does with a request for one model. */
interface Behaviour {
  status?: number;
  headers?: string[];
  body?: string | Uint8Array;
  /** Later pieces of a chunked answer, each sent after a pause. */
  then?: Array<string | Uint8Array>;
  /** After the pieces: close cleanly (default), cut the connection, or keep it open. */
  end?: "clean" | "cut" | "hold";
  /** Raw bytes instead of a response, then close. */
  raw?: string;
  /** Never answer. */
  hang?: boolean;
}

let script: Record<string, Behaviour> = {};
let seen: unknown[] = [];
const sockets = new Set<Socket>();

const bytes = (data: string | Uint8Array) => Buffer.from(data as Uint8Array);
const chunk = (data: string | Uint8Array) => Buffer.concat([Buffer.from(`${bytes(data).length.toString(16)}\r\n`), bytes(data), Buffer.from("\r\n")]);

async function play(socket: Socket, b: Behaviour) {
  if (b.hang) return;
  if (b.raw !== undefined) return void socket.end(b.raw);
  const head = [`HTTP/1.1 ${b.status ?? 200} X`, "Connection: close", ...(b.headers ?? ["Content-Type: application/json"])];
  const body = bytes(b.body ?? "");
  if (!b.then && (b.end ?? "clean") === "clean") {
    socket.end(Buffer.concat([Buffer.from([...head, `Content-Length: ${body.length}`, "", ""].join("\r\n")), body]));
    return;
  }
  socket.write(Buffer.concat([Buffer.from([...head, "Transfer-Encoding: chunked", "", ""].join("\r\n")), body.length ? chunk(body) : Buffer.alloc(0)]));
  for (const piece of b.then ?? []) {
    await Bun.sleep(40);
    socket.write(chunk(piece));
  }
  if (b.end === "hold") return;
  await Bun.sleep(40);
  if (b.end === "cut") socket.destroy();
  else socket.end("0\r\n\r\n");
}

const server = createServer((socket) => {
  sockets.add(socket);
  socket.on("error", () => {});
  socket.on("close", () => sockets.delete(socket));
  let received = Buffer.alloc(0);
  let answered = false;
  socket.on("data", (data) => {
    received = Buffer.concat([received, data]);
    const split = received.indexOf("\r\n\r\n");
    if (answered || split < 0) return;
    const head = received.subarray(0, split).toString("latin1");
    const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0);
    const body = received.subarray(split + 4);
    if (body.length < length) return;
    answered = true;
    const header = (name: string) => new RegExp(`^${name}: *(.*)$`, "im").exec(head)?.[1] ?? null;
    const json = body.toString("utf8");
    const model = String((JSON.parse(json) as { model: unknown }).model);
    seen.push({
      line: head.split("\r\n")[0], body: json, type: header("content-type"), accept: header("accept"),
      agent: header("user-agent"), auth: header("authorization"),
    });
    void play(socket, script[model] ?? { status: 500, body: "boom" });
  });
});

let base = "";
let rust: ReturnType<typeof startDriver>;
const root = mkdtempSync(join(tmpdir(), "free-parity-"));

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `127.0.0.1:${(server.address() as { port: number }).port}`;
  rust = startDriver();
});

afterAll(() => {
  rust?.stop();
  for (const socket of sockets) socket.destroy();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

// --- the two sides -----------------------------------------------------------

const KEYS: Record<string, string> = {
  gemini: "k-gemini", groq: "k-groq", nim: "k-nim", cloudflare: "k-cf", "cloudflare-account": "acct id/é",
  zai: "k-zai", inception: "k-inception", amd: "k-amd",
};

type Op = Record<string, unknown> & { cmd: string };
interface Setup {
  script?: Record<string, Behaviour>;
  credentials?: Record<string, string | undefined>;
  /** Channel URL prefixes sent somewhere else than the fake endpoint. */
  rewrite?: Record<string, string>;
}

const rules = (extra: Record<string, string> = {}) => ({ ...extra, "https://": `http://${base}/` });

function bunSide(setup: Setup) {
  const db = new Database(":memory:");
  db.exec(migration);
  const store = createFreeUsageStore(() => db);
  let clock = START;
  let log: string[] = [];
  const credentials = { ...KEYS, ...setup.credentials } as Record<string, string | undefined>;
  const rewrite = Object.entries(rules(setup.rewrite));
  const router = createFreeRouter({
    usage: store,
    credential: (name) => credentials[name],
    now: () => clock,
    log: (line) => log.push(line),
    fetch: ((url: string, init: RequestInit) => {
      const rule = rewrite.find(([from]) => url.startsWith(from));
      return fetch(rule ? rule[1] + url.slice(rule[0].length) : url, init);
    }) as unknown as typeof fetch,
  });
  const why = (e: unknown) => (e as Error).message;
  const attempt = (run: () => unknown) => { try { return run() ?? null; } catch (e) { return { throws: why(e) }; } };

  async function chat(op: Op) {
    let res: Response;
    try { res = await router.chat(op.body as Record<string, unknown>); } catch (e) { return { throws: why(e) }; }
    const out = { status: res.status, headers: Object.fromEntries(res.headers) };
    if (op.cancel) {
      const reader = res.body!.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      return { ...out, read: value ? new TextDecoder().decode(value) : null };
    }
    try { return { ...out, body: await res.text() }; } catch (e) { return { ...out, breaks: `${(e as Error).name} ${why(e)}` }; }
  }

  return async (op: Op): Promise<unknown> => {
    const day = op.day as string;
    switch (op.cmd) {
      case "chat": return chat(op);
      case "advance": clock += op.ms as number; return 0;
      case "benched": return router.benched(op.id as string);
      case "models": return router.models();
      case "report": return attempt(() => router.usageReport(op.day as string | undefined));
      case "storeReport": return attempt(() => freeUsageReport(store, day));
      case "record": return attempt(() => store.record(op.channel as string, op.usage as never, op.estimate as number, day));
      case "budgetTake": return attempt(() => store.budgetTake(chainFor(op.channel as string)[0]!, op.body as never, day));
      case "rows": return attempt(() => [...store.rows(day).values()]
        .sort((a, b) => (a.channel < b.channel ? -1 : 1))
        .map((r) => [r.channel, r.requests, r.prompt_tokens, r.completion_tokens, r.estimated_tokens]));
      case "dump": return attempt(() => db.query("SELECT day, channel, requests, prompt_tokens, completion_tokens, estimated_tokens, neurons FROM free_router_usage ORDER BY day, channel").values());
      case "sql": return attempt(() => { db.exec(op.sql as string); });
      case "log": return log.splice(0);
      default: throw new Error(op.cmd);
    }
  };
}

/** Runs the same operations on both and compares, the calls received included. */
async function same(ops: Op[], setup: Setup = {}): Promise<{ answers: any[]; seen: any[] }> {
  const run = async (side: (op: Op) => Promise<unknown>) => {
    script = setup.script ?? {};
    seen = [];
    const answers: unknown[] = [];
    for (const op of ops) answers.push(JSON.parse(JSON.stringify(await side(op))));
    for (const socket of sockets) socket.destroy();
    return { answers, seen };
  };
  const bun = await run(bunSide(setup));
  await rust.ask({ cmd: "new", migration, now: START, credentials: JSON.parse(JSON.stringify({ ...KEYS, ...setup.credentials })), rewrite: rules(setup.rewrite) });
  const native = await run((op) => rust.ask(op));
  expect(native.answers).toEqual(bun.answers);
  expect(native.seen).toEqual(bun.seen);
  return bun as { answers: any[]; seen: any[] };
}

const messages = [{ role: "user", content: "hi é 日 😀" }];
const ask = { model: "free-auto", messages };
const chat = (body: Record<string, unknown> = ask, extra: Record<string, unknown> = {}): Op => ({ cmd: "chat", body, ...extra });
const after: Op[] = [{ cmd: "log" }, { cmd: "dump" }, { cmd: "report" }, ...FREE_CHANNELS.map((c) => ({ cmd: "benched", id: c.id }))];
const answerOf = (usage?: unknown, content = "ok") => JSON.stringify({ choices: [{ message: { content } }], ...(usage === undefined ? {} : { usage }) });
const good: Behaviour = { body: answerOf({ prompt_tokens: 120, completion_tokens: 30 }) };
const sse = ["Content-Type: text/event-stream"];
const models = FREE_CHANNELS.map((c) => c.model);

// --- every way a channel can fail -------------------------------------------

const failures: Record<string, Behaviour> = {
  "429": { status: 429, body: "slow down" },
  "500": { status: 500, body: "boom\nsecond line" },
  "503": { status: 503, body: "é".repeat(400) },
  "599": { status: 599 },
  "401": { status: 401, body: "no" },
  "403": { status: 403 },
  "404": { status: 404 },
  "410": { status: 410, body: "gone" },
  "400 degraded": { status: 400, body: '{"detail":"Function: DeGrAdEd function cannot be invoked"}' },
  "413": { status: 413, body: "too large" },
  "error in the body": { body: '{"error":{"message":"upstream overloaded"}}' },
  "error event": { headers: sse, body: 'data: {"error":{"message":"x"}}\n\n' },
  "error event then more": { headers: sse, body: 'data: {"error":1}\n\n', end: "hold" },
  "closed before the head": { raw: "" },
  "not HTTP": { raw: "garbage\r\n\r\n" },
  "closed before the body": { raw: "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n" },
  "bad gzip": { headers: ["Content-Encoding: gzip"], body: "not gzip at all" },
};

describe("same channel, same answer, for every combination of failures", () => {
  const names = Object.keys(failures);

  for (const name of names) {
    test(`first channel: ${name}`, async () => {
      const { answers } = await same([chat(), ...after, chat(), { cmd: "log" }], { script: { [models[0]!]: failures[name]!, [models[1]!]: good } });
      expect(answers[0].headers["x-free-router-channel"]).toBe(FREE_CHANNELS[1]!.id);
    });
  }

  // Every ordered pair on the first two channels, the third one answers.
  test("every pair of failures on the first two channels", async () => {
    for (const first of names) {
      for (const second of names) {
        const { answers } = await same([chat(), { cmd: "log" }, chat(), { cmd: "log" }, { cmd: "dump" }], {
          script: { [models[0]!]: failures[first]!, [models[1]!]: failures[second]!, [models[2]!]: good },
        });
        expect([first, second, answers[0].headers["x-free-router-channel"]]).toEqual([first, second, FREE_CHANNELS[2]!.id]);
      }
    }
  }, 300_000);

  // A failure that walks down the whole chain: channel n is the first good one.
  test("every depth of the chain, with each failure", async () => {
    for (const [i, name] of names.entries()) {
      const depth = i % FREE_CHANNELS.length;
      const scripted: Record<string, Behaviour> = {};
      for (let n = 0; n < depth; n++) scripted[models[n]!] = failures[names[(i + n) % names.length]!]!;
      scripted[models[depth]!] = good;
      await same([chat(), ...after], { script: scripted });
    }
  }, 120_000);

  test("every channel down: 503 with what each one said, then all benched", async () => {
    const scripted = Object.fromEntries(models.map((m, i) => [m, failures[names[i % names.length]!]!]));
    const { answers } = await same([chat(), ...after, chat(), { cmd: "log" }], { script: scripted });
    expect(answers[0].status).toBe(503);
  });

  test("bench lengths: who is tried again after each cooldown", async () => {
    const scripted = { [models[0]!]: failures["429"]!, [models[1]!]: failures["500"]!, [models[2]!]: failures["410"]!, [models[3]!]: failures["closed before the head"]!, [models[4]!]: good };
    const round: Op[] = [chat(), { cmd: "log" }];
    await same([
      ...round, ...round, { cmd: "advance", ms: 119_999 }, ...round, { cmd: "advance", ms: 2 }, ...round,
      { cmd: "advance", ms: 180_000 }, ...round, { cmd: "advance", ms: 3_600_000 }, ...round, ...after,
    ], { script: scripted });
  });

  test("a genuine 4xx goes back and burns no other channel", async () => {
    const replies: Behaviour[] = [
      { status: 400, body: '{"error":{"message":"bad \\"field\\""}}' }, { status: 422, body: "\u0001\u2028tab\there" },
      { status: 400, body: `${"a".repeat(299)}😀 tail` }, { status: 402, body: "\uFEFFpay" },
      { status: 400, body: "x".repeat(299) + "DEGRADED" }, { status: 302, body: "moved" },
      { status: 400, body: "partial", end: "cut" },
    ];
    for (const reply of replies) await same([chat(), ...after], { script: { [models[0]!]: reply } });
  });

  test("a channel without its credential is skipped, a header it cannot send benches it", async () => {
    const { answers } = await same([chat(), ...after], {
      script: { [models[5]!]: good },
      credentials: { gemini: undefined, amd: "", groq: "a\nb", nim: "日" },
    });
    expect(answers[0].headers["x-free-router-channel"]).toBe(FREE_CHANNELS[5]!.id);
    await same([chat({ ...ask, model: "cf-gpt-oss-120b" }), { cmd: "log" }], { credentials: { "cloudflare-account": undefined } });
    await same([chat({ ...ask, model: "gemini-3.8-flash" }), { cmd: "log" }], { script: { [models[0]!]: good }, credentials: { gemini: "  clé\t " } });
  });

  test("refused connection and unknown host", async () => {
    await same([chat(), ...after], {
      script: { [models[3]!]: good },
      rewrite: {
        "https://generativelanguage.googleapis.com/": "http://127.0.0.1:1/",
        "https://developer.amd.com.cn/": "http://nonexistent.invalid/",
      },
    });
  });

  test("a channel that never answers is aborted and benched (25 s on each side)", async () => {
    await same([chat(), ...after], { script: { [models[0]!]: { hang: true }, [models[1]!]: good } });
  }, 90_000);
});

describe("choosing channels by model id", () => {
  const ids = [
    undefined, "", "free-auto", "free-auto:nim-nemotron-ultra", "free-auto:glm-4.5-flash", "free-auto:none",
    "mercury-2.5", "kilo/some/model:free", "nim/x", "groq/", "/x", "nobody/x", "constructor/x", "__proto__/y",
    "toString/z", "valueOf/", "prototype/x", "日本",
  ];

  test("chainFor", async () => {
    for (const model of ids) {
      expect(await rust.ask({ cmd: "chainFor", model }), String(model)).toEqual(JSON.parse(JSON.stringify(chainFor(model))));
    }
  });

  test("chat on each of them, benched or not, the broken provider names included", async () => {
    const scripted = { x: good, "some/model:free": good, [models[0]!]: failures["429"]!, "mercury-2.5": failures["500"]! };
    const ops: Op[] = [chat()];
    for (const model of ids) ops.push(chat({ ...ask, model }), { cmd: "log" }, chat({ ...ask, model }), { cmd: "log" });
    ops.push(chat({ ...ask, model: 7 }), ...after);
    await same(ops, { script: scripted });
  }, 120_000);

  test("a model name that cannot go in the channel header", async () => {
    for (const name of ["é", "日", "a\nb", " x \t", "x\r\n"]) {
      await same([chat({ ...ask, model: `kilo/${name}` }), { cmd: "log" }, { cmd: "dump" }], { script: { [name]: good } });
    }
  });
});

describe("the request sent upstream", () => {
  test("payload, headers, and the fields Gemini never receives", async () => {
    const body = {
      "10": 1, b: 1.5, "2": 1e21, stream: false, parallel_tool_calls: true, store: false, metadata: {}, prompt_cache_key: "k",
      model: "gemini-3.8-flash", messages: [{ content: "a\u0000\u001f\u2028\"\\", n: -0, big: 12345678901234567890, small: 1e-7 }],
    };
    await same([chat(body), chat({ ...body, model: "mercury-2.5", stream: "yes" }), chat({ ...body, model: "mercury-2.5", stream: 0 })], {
      script: { [models[0]!]: good, "mercury-2.5": good },
    });
  });
});

describe("after the first byte", () => {
  const events = [
    'data: {"choices":[{"delta":{"content":"o"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"k"}}]}\r\n\r\n',
    'data: {"choices":[],"usage":{"prompt_tokens":900,"completion_tokens":40}}\n\n',
    "data: [DONE]\n\n",
  ];
  const run = async (b: Behaviour, body: Record<string, unknown> = { ...ask, stream: true }, extra: Record<string, unknown> = {}) =>
    same([chat(body, extra), ...after], { script: { [models[0]!]: b, [models[1]!]: good } });

  test("a stream is forwarded whole and its final usage counted", async () => {
    const { answers } = await run({ headers: sse, body: events[0], then: events.slice(1) });
    expect(answers[0].body).toBe(events.join(""));
  });

  test("no usage: the estimate; a long stream: usage read from the tail", async () => {
    await run({ headers: sse, body: events[0] });
    await run({ headers: sse, body: `data: {"choices":[{"delta":{"content":"${"z".repeat(40_000)}"}}]}\n\n`, then: events.slice(2) });
    await run({ body: answerOf(undefined, "w".repeat(70_000)) }, ask);
    await run({ body: "" }, ask);
    await run({ status: 204 }, { model: "free-auto" });
    await run({ body: gzipSync(answerOf({ prompt_tokens: 3 })), headers: ["Content-Encoding: gzip", "Content-Type: a/b", "Content-Type: c/é"] }, ask);
    await run({ body: answerOf({ prompt_tokens: "12", completion_tokens: null }), headers: [] }, { ...ask, messages: null });
  });

  test("a stream that breaks is not retried, and is counted", async () => {
    const { answers, seen: calls } = await run({ headers: sse, body: events[0], then: [events[1]!], end: "cut" });
    expect(answers[0].breaks).toBeDefined();
    expect(calls.length).toBe(1);
  });

  // Cut in the same write as the first bytes, Bun itself races (it hands them
  // over about four times in five): only the late cut can be compared.
  test("a body shorter than announced breaks after its first bytes", async () => {
    await run({ body: "abc", then: [], end: "cut" }, ask);
  });

  test("a stream cancelled by the client is counted", async () => {
    await run({ headers: sse, body: events[0], end: "hold" }, { ...ask, stream: true }, { cancel: true });
  });
});

// --- usage, database, keys ----------------------------------------------------

describe("usage", () => {
  test("utcDay, with a timestamp no date can hold", async () => {
    for (const now of [0, -1, START, 951_782_399_999, 4_102_444_800_000, 253_402_300_800_000, -62_198_755_200_001, 8_640_000_000_000_000, 8_640_000_000_000_001]) {
      let expected: unknown;
      try { expected = utcDay(now); } catch { expected = { throws: true }; }
      expect(await rust.ask({ cmd: "utcDay", now }), String(now)).toEqual(expected);
    }
  });

  test("extractUsage, on broken and odd inputs", async () => {
    const usage = (u: unknown) => JSON.stringify({ usage: u });
    const inputs = [
      "", "not json", "[1]", "null", "data: {broken\n", usage(null), usage(7), usage([1]), usage({}), usage({ total_tokens: 3 }),
      usage({ prompt_tokens: "0x1F", completion_tokens: " 2e3 " }), usage({ prompt_tokens: true, completion_tokens: [["5"]] }),
      usage({ prompt_tokens: "nan", completion_tokens: {} }), usage({ prompt_tokens: "inf", completion_tokens: -2.5 }),
      `data: ${usage({ prompt_tokens: 1 })}\r\ndata:${usage({ completion_tokens: 2 })}\ndata: [DONE]`,
      `\uFEFF${usage({ prompt_tokens: 4 })}`, '{"x":"\\ud83d","usage":{"prompt_tokens":6}}',
    ];
    for (const data of inputs) {
      expect(await rust.ask({ cmd: "extractUsage", data }), data).toEqual(JSON.parse(JSON.stringify(extractUsage(new TextEncoder().encode(data)))));
    }
  });

  test("neuronsEstimate", async () => {
    const bodies = [{}, { messages: null, tools: null }, { messages, tools: [{ a: 1 }], max_tokens: 100 }, { max_tokens: 0 },
      { max_tokens: null, max_completion_tokens: 9999 }, { max_tokens: "abc" }, { max_tokens: -500 }, { messages: "😀".repeat(33), max_tokens: "70" }];
    for (const body of bodies) expect(await rust.ask({ cmd: "neuronsEstimate", body }), JSON.stringify(body)).toBe(neuronsEstimate(body));
  });

  test("record, rows, budgetTake, the report and the 14 days kept", async () => {
    const ops: Op[] = [];
    for (let d = 1; d <= 16; d++) ops.push({ cmd: "record", channel: "mercury-2.5", usage: null, estimate: 10.9, day: `2026-12-${String(d).padStart(2, "0")}` });
    const day = "2026-12-07";
    ops.push(
      { cmd: "record", channel: "groq-qwen3.8-27b", usage: { prompt_tokens: 100.5, completion_tokens: 20 }, estimate: 0, day },
      { cmd: "record", channel: "gemini-3.8-flash", usage: { prompt_tokens: 1e9, completion_tokens: -5 }, estimate: 0, day },
      { cmd: "record", channel: "not-a-channel", usage: null, estimate: -3.5, day },
    );
    const big = { messages: [{ role: "user", content: "x".repeat(400) }], max_tokens: 4000 };
    for (let i = 0; i < 34; i++) ops.push({ cmd: "budgetTake", channel: "cf-gpt-oss-120b", body: big, day });
    ops.push({ cmd: "budgetTake", channel: "mercury-2.5", body: big, day }, { cmd: "rows", day }, { cmd: "storeReport", day }, { cmd: "report", day }, { cmd: "report" }, { cmd: "models" }, { cmd: "benched", id: "no-such-channel" }, { cmd: "dump" });
    await same(ops);
  });

  test("a database without the table: record, budgetTake, rows and the report throw, an answer does not", async () => {
    const day = "2026-12-07";
    const { answers } = await same([
      { cmd: "sql", sql: "DROP TABLE free_router_usage" },
      { cmd: "record", channel: "mercury-2.5", usage: null, estimate: 1, day },
      { cmd: "budgetTake", channel: "cf-gpt-oss-120b", body: {}, day },
      { cmd: "rows", day }, { cmd: "storeReport", day }, { cmd: "report" },
      chat({ ...ask, model: "cf-gpt-oss-120b" }), chat(), { cmd: "log" },
    ], { script: { [models[0]!]: good } });
    expect(answers[1].throws).toContain("no such table");
    expect(answers[7].status).toBe(200);
    expect(answers[8].join()).toContain("usage-error");
  });
});

describe("the keys", () => {
  let n = 0;
  const pair = () => {
    n++;
    const dirs = [join(root, `bun-${n}`), join(root, `rust-${n}`)] as const;
    for (const d of dirs) mkdirSync(d);
    return dirs;
  };
  const fileOf = (dir: string) => {
    const file = join(dir, "s", "free-router-keys.json");
    if (!existsSync(file)) return null;
    const posix = process.platform !== "win32";
    return [readFileSync(file, "utf8"), posix && statSync(file).mode & 0o777, posix && statSync(join(dir, "s")).mode & 0o777, readdirSync(join(dir, "s"))];
  };
  const thrown = <T>(run: () => T) => { try { return run(); } catch { return { throws: true }; } };

  test("readFreeCredentials and saveFreeCredentials, damaged files included", async () => {
    const [b, r] = pair();
    const both = async (entries: Record<string, unknown>) => {
      expect(await rust.ask({ cmd: "saveKeys", dir: join(r, "s"), entries })).toEqual(saveFreeCredentials(entries, join(b, "s")));
      expect(fileOf(r)).toEqual(fileOf(b));
    };
    const read = async () => expect(JSON.stringify(await rust.ask({ cmd: "readKeys", dir: join(r, "s") }))).toBe(JSON.stringify(readFreeCredentials(join(b, "s"))));
    await read();
    await both({ groq: "  ", nim: 7, nobody: "x" });
    await both({ zai: " z ", gemini: "g\u00a0\ufeff", nobody: "x" });
    await both({ groq: "q", zai: "z2" });
    await read();
    for (const content of ["not json", "[]", "7", "null", "\uFEFF{}", '{"groq":"a","groq":" b ","amd":null}']) {
      for (const d of [b, r]) writeFileSync(join(d, "s", "free-router-keys.json"), content);
      await read();
      await both({ amd: "new" });
    }
  });

  test("saveFreeCredentials where the folder cannot be made", async () => {
    const [b, r] = pair();
    for (const d of [b, r]) writeFileSync(join(d, "file"), "");
    const expected = thrown(() => saveFreeCredentials({ groq: "q" }, join(b, "file", "s")));
    expect(expected).toEqual({ throws: true });
    expect(await rust.ask({ cmd: "saveKeys", dir: join(r, "file", "s"), entries: { groq: "q" } })).toEqual(expected);
  });

  test("the jcode env file under the home, an empty home included", async () => {
    expect(await rust.ask({ cmd: "nimEnvFile", home: homedir() })).toBe(NIM_ENV_FILE);
    expect(await rust.ask({ cmd: "nimEnvFile", home: "" })).toBe(join("", "Library", "Application Support", "jcode", "openai-compatible.env"));
  });

  test("readEnvFileValue", async () => {
    const file = join(root, "env");
    writeFileSync(file, 'A=1\r\n B = "two" \nC=""\nD="\nE=a=b\nnoeq\nF=\'x\'\nG=\uFEFF y\u00a0\n');
    for (const [path, variable] of [..."ABCDEFGZ"].map((v) => [file, v]).concat([[join(root, "none"), "A"], [root, "A"]])) {
      expect(await rust.ask({ cmd: "envValue", path, variable }), variable).toEqual(readEnvFileValue(path!, variable!));
    }
  });

  test("importFreeKeysFromKeychain: found, missing, merged", async () => {
    const [b, r] = pair();
    const envFile = join(root, "nim.env");
    writeFileSync(envFile, 'OPENAI_COMPAT_API_KEY="nim-secret"\n');
    for (const [keychain, env, account] of [
      [Object.fromEntries(KEYCHAIN_SOURCES.slice(0, 5).map((s) => [s.service, `secret-${s.name}`])), envFile, " acct "],
      [{ groq: "second", gemini: "" }, join(root, "none"), "   "],
      [{}, join(root, "none"), undefined],
    ] as const) {
      const expected = importFreeKeysFromKeychain({ secretsDir: join(b, "s"), nimEnvFile: env, cloudflareAccount: account, readKeychain: (service) => (keychain as Record<string, string>)[service] ?? null });
      expect(await rust.ask({ cmd: "import", dir: join(r, "s"), envFile: env, account, sources: KEYCHAIN_SOURCES, keychain })).toEqual(expected);
      expect(fileOf(r)).toEqual(fileOf(b));
    }
  });

  test("importFreeKeysFromKeychain where the folder cannot be made", async () => {
    const [b, r] = pair();
    for (const d of [b, r]) writeFileSync(join(d, "file"), "");
    const envFile = join(root, "none");
    const expected = thrown(() => importFreeKeysFromKeychain({ secretsDir: join(b, "file", "s"), nimEnvFile: envFile, readKeychain: () => "v" }));
    expect(expected).toEqual({ throws: true });
    const keychain = Object.fromEntries(KEYCHAIN_SOURCES.map((s) => [s.service, "v"]));
    expect(await rust.ask({ cmd: "import", dir: join(r, "file", "s"), envFile, sources: KEYCHAIN_SOURCES, keychain })).toEqual(expected);
  });

  // A stand-in for the `security` tool: POSIX shells only.
  test.skipIf(process.platform === "win32")("the Keychain reader, with and without the tool", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "security"), '#!/bin/sh\ncase "$3" in ok) echo "  value  ";; empty) echo;; *) exit 44;; esac\n');
    chmodSync(join(bin, "security"), 0o755);
    const reader = join(import.meta.dir, "../../server/providers/free-router/keychain-import.ts");
    for (const path of [bin, join(root, "nothing")]) {
      const saved = process.env.PATH;
      process.env.PATH = path;
      const other = startDriver();
      process.env.PATH = saved;
      try {
        for (const service of ["ok", "empty", "absent"]) {
          // A process of its own: `Bun.spawnSync` resolves on the PATH it started with.
          const bun = Bun.spawnSync([process.execPath, "-e", `import { securityKeychainReader as read } from ${JSON.stringify(reader)};
            let out; try { out = read(${JSON.stringify(service)}, "a"); } catch { out = { throws: true }; } console.log(JSON.stringify(out));`], { env: { PATH: path } });
          const expected = JSON.parse(bun.stdout.toString());
          expect(await other.ask({ cmd: "keychain", service, account: "a" }), `${path} ${service}`).toEqual(expected);
        }
      } finally {
        other.stop();
      }
    }
  });
});
