/**
 * @covers RUSTSRV-05
 * The money area of the Rust crate against the answers recorded from the Bun
 * server (`parity_money.cases.json`): every number equal to the last bit, so
 * equal to the cent. The cases of the Bun tests of these files are among the
 * inputs, and the error cases too.
 *
 *   cargo build --release --manifest-path native/server-metering/Cargo.toml
 *   bun test ./native/server-metering/parity_money.test.ts
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver";
import { HOUR, assistant, foldersAt, sec, seeded, wire } from "./parity-kit";

import { projectIdForPath } from "../../shared/board";
import { modelPrice, ownModelPrice } from "../../shared/model-pricing";
import { costTokens, contextTokens, partsFromMessage, partsFromTask } from "../../shared/token-cost";
import { contextWindowFor as sharedWindow, windowCoveringMeasure, windowModelFor } from "../../shared/context-window";
import { CONTEXT_CRITICAL_PERCENT, CONTEXT_CRITICAL_TOKENS, CONTEXT_WARN_PERCENT, CONTEXT_WARN_TOKENS, DEFAULT_CONTEXT_WINDOW } from "../../shared/context-thresholds";
import { recordedCases } from "../recorded";

type QuotaHistorySample = { t: number; s: Record<string, number>; r?: Record<string, number> };

setDefaultTimeout(60_000);

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-money-")));
const TZ = process.env.TZ || "UTC";
const driver = startDriver({ ...process.env, TZ });
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const roots: Record<string, string> = { root, home: homedir() };
const cases = recordedCases(import.meta.path, roots);
const was = cases.take;
const rust = <T = any>(op: string, args: unknown) => driver.call<T>(`money.${op}`, args);
const same = async (op: string, args: unknown, expected: unknown) => {
  const got = await rust(op, args);
  expect(got, `${op} ${JSON.stringify(args).slice(0, 400)}`).toEqual(wire(expected));
};

const { rnd, pick, int } = seeded(7);

const MODELS = [
  "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5",
  "claude-haiku-5-5", "claude-haiku-4-5", "claude-fable-5-2", "claude-fable-5-1", "claude-mythos-5", "gpt-4o", "gpt-4o-mini", "gpt-o3",
  "gpt-o3-mini", "gpt-4o-2024-08-06", "openai/gpt-4o", "azure/gpt-4o", "anthropic/claude-haiku-4.5", "anthropic/claude-haiku-4.50",
  "us.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5@20251001", "vendor/gpt-4.5", "claude-opus-5-5[1m]", "claude-code:claude-opus-5-5",
  "topics:claude-sonnet-5-6", "openrouter/anthropic/claude-opus-4.8:nitro", "claude-opus-5-7", "claude-haiku-6", "claude-fable-6-1", "claude-mythos-5-3",
  "claude-3-7-sonnet", "claude-3-5-haiku", "claude-3-opus", "opus", "sonnet", "haiku", "fable", "o3", "o3-mini", "gpt-4.1", "CLAUDE-OPUS-5-5 ",
  "claude-opus-4-20250514", "claude-opus-4-1-20250805", "totally-unknown-model-xyz", "gpt-oss:20b", "",
];

describe("prices", () => {
  test("the row of every id", async () => {
    for (const model of MODELS) await same("price", { model }, { price: modelPrice(model), own: ownModelPrice(model) });
  });

  test("costs, to the last bit", async () => {
    for (let i = 0; i < 600; i++) {
      const model = pick(MODELS);
      const token = () => (rnd() < 0.1 ? -int(10) : rnd() < 0.2 ? 0 : int(rnd() < 0.5 ? 2_000 : 400_000));
      const args = {
        model, fastMode: rnd() < 0.3, freshInputTokens: token(), outputTokens: token(), cacheReadTokens: token(),
        cacheCreationTokens: token(), cacheCreation1hTokens: token(),
      };
      await same("cacheCost", args, was("cacheCost"));
      await same("cost", { model, input: args.freshInputTokens, output: args.outputTokens, fast: args.fastMode },
        was("cost"));
    }
  });

  test("a list of calls, and one call in the API's shape", async () => {
    for (let i = 0; i < 200; i++) {
      const calls = Array.from({ length: int(5) }, () => {
        const read = int(150_000), write = int(20_000);
        return {
          inputTokens: read + write + int(5_000), outputTokens: int(4_000), cacheRead: read, cacheCreation: write,
          cacheCreation1h: int(30_000), fastMode: rnd() < 0.2, ...(rnd() < 0.5 ? { model: pick(MODELS) } : {}),
        };
      });
      const model = pick(MODELS);
      await same("callsCost", { calls, model }, was("callsCost"));
      const call = { input: int(3000), output: int(3000), cacheRead: int(200_000), cacheWrite: int(9000), cacheWrite1h: int(9000), fastMode: rnd() < 0.2 };
      const m = rnd() < 0.1 ? null : pick(MODELS);
      await same("apiCallCost", { model: m, call }, was("apiCallCost"));
    }
  });

  test("the turn accumulator and the token counts", async () => {
    for (let i = 0; i < 100; i++) {
      const calls = Array.from({ length: int(4) }, () => ({
        inputTokens: rnd() < 0.1 ? "x" : int(90_000), outputTokens: int(900), cacheRead: int(80_000),
        cacheCreation: int(5_000), cacheCreation1h: rnd() < 0.3 ? 9_000 : int(100),
      }));
      await same("turn", { calls }, was("turn"));
      const parts = rnd() < 0.1 ? null : { billable: int(1000) - 100, cacheRead: int(1005) };
      const row = { usagePromptTokens: int(5000), usageCompletionTokens: int(100) - 10, cacheReadTokens: int(6000) - 100 };
      const task = { agentTokens: int(5000) - 100, agentCacheReadTokens: int(100) };
      await same("tokens", { parts, ...row, ...task }, [costTokens(parts), contextTokens(parts), partsFromMessage(row), partsFromTask(task)]);
    }
  });
});

describe("context", () => {
  test("declared windows", async () => {
    for (const [provider, windows, model] of [
      ["a", { "Qwen-200k": 200_000.4, bad: -1, worse: "x" }, "qwen-200K"],
      ["b", { other: 5 }, "qwen-200k"],
      ["a", null, "qwen-200k"],
    ] as const) {
      await same("declare", { provider, windows, model }, was("declare"));
    }
  });

  test("measures, levels and the frame on the wire", async () => {
    const models = [null, "claude-opus-5", "claude-opus-5[1m]", "claude-haiku-4-5", "claude-sonnet-5-6", "nobody-7b", ""];
    for (let i = 0; i < 300; i++) {
      const current = pick(models), model = pick(models);
      const used = pick([0, -3, 100, 199_999, 200_000, 140_000, 400_000, 576_211, 700_000, 1_200_000, int(1_100_000)]);
      const measure = { model, windowTokens: pick([0, 200_000, 1_000_000]), estimated: rnd() < 0.5, usedTokens: used };
      const declared = rnd() < 0.2 ? pick([200_000, 128_000.6, 0]) : null;
      const cost = rnd() < 0.2 ? { amount: 1.25, currency: "USD" } : null;
      const usageRow = { inputTokens: int(100), cacheRead: rnd() < 0.2 ? -1 : int(100), cacheCreation: int(100), outputTokens: 7 };
      // The answers of the window table, as Bun's own functions give them.
      const windows: Record<string, unknown> = {}, covering: Record<string, unknown> = {}, windowModel: Record<string, unknown> = {};
      const candidates = [null, current, model, windowModelFor(current, model)];
      windowModel[JSON.stringify([current, model])] = windowModelFor(current, model);
      const bunWindows = [measure.windowTokens && { tokens: measure.windowTokens, known: !measure.estimated }, { tokens: 0, known: !measure.estimated },
        declared ? { tokens: Math.round(declared), known: true } : null];
      for (const m of candidates) {
        const w = sharedWindow(m);
        windows[JSON.stringify([m, null])] = w;
        bunWindows.push(w);
      }
      for (const w of bunWindows) {
        if (!w) continue;
        for (const m of candidates) covering[JSON.stringify([w.tokens, w.known, m, used])] = windowCoveringMeasure(w, m, used);
      }
      const table = {
        windows, covering, windowModel, defaultWindow: DEFAULT_CONTEXT_WINDOW,
        percentLevels: [CONTEXT_WARN_PERCENT, CONTEXT_CRITICAL_PERCENT], tokenLevels: [CONTEXT_WARN_TOKENS, CONTEXT_CRITICAL_TOKENS],
      };
      await same("context", { table, measure, current, declared, cost, usageRow }, was("context"));
    }
  });
});

const usageRecordsSchema = `
  CREATE TABLE usage_records (id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), timestamp INTEGER NOT NULL, session_key TEXT NOT NULL,
    topic_id TEXT, model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost_usd REAL, purpose TEXT, provider TEXT,
    cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER, duration_ms INTEGER, measured INTEGER NOT NULL DEFAULT 1,
    error TEXT, project_path TEXT, author_person_id TEXT, label TEXT);
  CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', session_key TEXT NOT NULL, provider TEXT, project_path TEXT, model TEXT, icon TEXT);`;

let dbs = 0;
/** A database file built by `fill`. */
function twin(schema: string, fill: (db: Database) => void = () => {}): { path: string } {
  const path = join(root, `db-${++dbs}.sqlite`);
  const db = new Database(path);
  db.exec(schema);
  fill(db);
  db.close();
  return { path };
}
const rows = (db: Database | string, sql: string) => {
  const d = typeof db === "string" ? new Database(db) : db;
  const out = d.query(sql).all();
  if (typeof db === "string") d.close();
  return out;
};

describe("side calls", () => {
  test("pricing, the log line and the row", async () => {
    const at = Date.parse("2026-10-12T08:00:00.123Z");
    const usages = [
      null,
      { promptTokens: 0, completionTokens: 0 },
      { promptTokens: 0, completionTokens: 0, costUsd: 0.5 },
      { promptTokens: 0, completionTokens: 0, cacheReadTokens: 10 },
      { promptTokens: 0, completionTokens: 0, cacheCreationTokens: 10 },
      { promptTokens: 0, completionTokens: 9 },
      { promptTokens: 30_000, completionTokens: 40, cacheReadTokens: 10_000, cacheCreationTokens: 15_000, cacheCreation1hTokens: 99_000, model: "claude-sonnet-5-5" },
      { promptTokens: 100, completionTokens: 4, model: "nobody" },
      { promptTokens: 100, completionTokens: 4, costUsd: -1 },
      { promptTokens: 100, completionTokens: 4, costUsd: 0.03125 },
      { promptTokens: 1234, completionTokens: 5, costUsd: 0.00005 },
    ];
    const { path } = twin(usageRecordsSchema, (db) => db.run("INSERT INTO topics (id, session_key) VALUES ('t1', 'sk1')"));
    const log = console.log;
    console.log = () => {};
    try {
      for (const usage of usages) {
        for (const extra of [{}, { thrown: "boom \"x\"\n" + "y".repeat(300) }, { error: "cli died" }]) {
          const args = {
            provider: "claude-code", at, durationMs: 1234, runModel: pick(["claude-haiku-5-5", ""]),
            options: rnd() < 0.5 ? { purpose: "title", sessionKey: pick(["sk1", "zz", ""]) } : undefined,
            result: { usage, ...("error" in extra ? { error: extra.error } : {}) },
            ...("thrown" in extra ? { thrown: extra.thrown } : {}),
          };
          await same("sideCall", { ...args, db: path }, was("side call"));
        }
      }
    } finally {
      console.log = log;
    }
    const q = "SELECT timestamp, typeof(timestamp), session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd, purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, duration_ms, measured, error FROM usage_records ORDER BY rowid";
    expect(rows(path, q)).toEqual(was("side call rows"));
  });
});

describe("usage store", () => {
  test("orphan temp files", async () => {
    const now = 1_800_000_000_000;
    for (const name of ["a.json", "a.json.tmp.12.1", `a.json.tmp.77.${now}`, `a.json.tmp.12.${now - 60_000}`, "a.json.tmp.x.y", "a.json.tmp.12", "a.json.tmp.77"]) {
      await same("orphan", { name, pid: 77, now }, was("orphan"));
    }
  });

  test("the day file and the summary are byte for byte the same", async () => {
    const rustBase = join(root, "store-rust");
    const records = Array.from({ length: 40 }, (_, i) => ({
      timestamp: NOW - i * 40_000_000, sessionKey: `s${i % 3}`, ...(i % 4 ? { topicId: pick(["t1", "t2", "7", "3"]) } : {}),
      model: pick(["claude-opus-5-5", "gpt-4o", "3"]), inputTokens: int(1000), outputTokens: int(100), totalTokens: int(1100), costUsd: rnd() / 7,
    }));
    mkdirSync(join(rustBase, "data", "usage"), { recursive: true });
    writeFileSync(join(rustBase, "data", "usage", "2026-01-01.json"), "{ torn");
    writeFileSync(join(rustBase, "data", "usage", "2026-01-02.json"), JSON.stringify([records[1], records[2]]));
    writeFileSync(join(rustBase, "data", "usage", "summary.json.tmp.1.5"), "old");
    await rust("store", { dir: rustBase, append: records });
    // Records are appended to the file of the day they are written in: that date is the run's own.
    const named = (text: string) => text.replaceAll(new Date().toISOString().slice(0, 10), "<today>");
    const dump = (base: string) => Object.fromEntries(readdirSync(join(base, "data", "usage")).sort().map((f) => [named(f), named(readFileSync(join(base, "data", "usage", f), "utf8"))]));
    expect(dump(rustBase)).toEqual(was("store files"));
    const rebuilt = was("store rebuilt");
    // The rebuild adds the day files in the order the directory lists them, which changes with today's name:
    // its sums are held to twelve figures, not to the last bit.
    const rounded = (text: string) => JSON.parse(named(text), (_, v) => (typeof v === "number" && !Number.isInteger(v) ? Number(v.toPrecision(12)) : v));
    expect(rounded(JSON.stringify(await rust("store", { dir: rustBase, rebuild: true })))).toEqual(rounded(JSON.stringify(rebuilt)));
    expect(rounded(dump(rustBase)["summary.json"]!)).toEqual(rounded(was("store summary")));
  });
});

const NOW = Date.parse("2026-11-26T12:00:00Z");

/** A history with several accounts, resets, noise, missing `r`, foreign keys. */
function randomHistory(now: number): QuotaHistorySample[] {
  const accounts = ["a@x", "b@x", "c@x"].slice(0, 1 + int(3));
  const level = new Map(accounts.map((a) => [a, int(100)]));
  const out: QuotaHistorySample[] = [];
  for (let t = now - 30 * HOUR; t <= now - int(3) * HOUR; t += int(3) * 600_000 + 600_000) {
    const s: Record<string, number> = {}, r: Record<string, number> = {};
    for (const a of accounts) {
      if (rnd() < 0.15) continue;
      let v = level.get(a)! + int(5) - 1;
      if (rnd() < 0.03) v = int(10);
      v = Math.max(0, Math.min(100, v));
      level.set(a, v);
      s[`claude|${a}|7d`] = v;
      if (rnd() < 0.7) s[`claude|${a}|5h`] = int(101);
      if (rnd() < 0.3) r[`claude|${a}|7d`] = sec(now + (int(100) - 10) * HOUR);
      if (rnd() < 0.2) r[`claude|${a}|5h`] = sec(now + (int(8) - 2) * HOUR);
    }
    if (rnd() < 0.2) s["codex|z|7d"] = int(100);
    if (rnd() < 0.05) s["broken"] = 1;
    out.push({ t: sec(t), s, ...(Object.keys(r).length ? { r } : {}) });
  }
  return rnd() < 0.3 ? out.reverse() : out;
}
const writeHistory = (name: string, samples: unknown[]) => {
  const file = join(root, name);
  writeFileSync(file, samples.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n\n");
  return file;
};

describe("quota history", () => {
  test("a false zero is no reset: the week is not charged again", async () => {
    const at = Math.floor(NOW / 1000) - 7200;
    const samples: QuotaHistorySample[] = [55, 0, 56, 3].map((v, i) => ({ t: at + i * 60, s: { "claude|a@example.com|7d": v } }));
    // The last drop never climbs back: that one is the real reset.
    const { points } = await rust<{ points: Array<[number, number]> }>("history", { samples, since: 0, now: NOW });
    expect(points).toEqual(was("false zero"));
    expect(points.reduce((sum, [, p]) => sum + p, 0)).toBe(4);
  });

  test("points per hour, latest readings and account weeks", async () => {
    for (let i = 0; i < 80; i++) {
      const samples = randomHistory(NOW);
      const since = NOW - int(30) * HOUR;
      await same("history", { samples, since, now: NOW }, was("history"));
    }
  });

  test("the five-hour window and a claude account's week", async () => {
    for (let i = 0; i < 60; i++) {
      const file = writeHistory(`five-${i}.jsonl`, randomHistory(NOW));
      // Both caches of Bun are module state: a new file per case, and the clock moves past the minute.
      const now = NOW - int(2) * 600_000 + i * 61_000;
      const account = pick([null, "a@x", "b@x", "zz"]), rotating = rnd() < 0.5, label = pick([null, "a@x", "nope"]), name = pick(["b@x", "c@x"]);
      await same("fiveHour", { file, now, account, rotating, label, name }, was("five hour"));
    }
    await same("fiveHour", { file: join(root, "none"), now: NOW, name: "a" }, { five: null, claude: null });
  });

  test("the sampler writes the same lines", async () => {
    const file = join(root, "sample-rust", "history.jsonl");
    const usage = { fiveHour: { utilization: 41.5, resetsAtMs: NOW + 3 * HOUR + 500 }, sevenDay: { utilization: 63, resetsAtMs: NOW + 90 * HOUR } };
    const steps = [
      { nowMs: NOW, email: " Me@X|y ", usage },
      { nowMs: NOW + 60_000, email: "me@xy", usage },
      { nowMs: NOW + 301_000, email: "me@xy", usage: { sevenDay: { utilization: 64 } } },
      { nowMs: NOW + 602_000, email: "other@x", usage },
      { nowMs: NOW + 903_000, email: null, usage },
      { nowMs: NOW + 1_203_000, email: "me@xy", usage: null },
      { nowMs: NOW + 1_503_000, email: "me@xy", usage: { fiveHour: usage.fiveHour } },
    ];
    for (const s of steps) {
      await same("sample", { file, now: s.nowMs, email: s.email, usage: s.usage }, was("sample"));
    }
    expect(readFileSync(file, "utf8")).toBe(was("sample file"));
  });
});

describe("cloud", () => {
  test("pace, seats, choice and the reasons a card waits", async () => {
    const states = ["ok", "ok", "ok", "quota", "billing", "github", "refused"] as const;
    for (let i = 0; i < 250; i++) {
      const samples = randomHistory(NOW);
      const names = ["one", "two", "three", "four"].slice(0, int(5));
      const accounts = names.map((account) => ({
        account, label: pick([null, "a@x", "b@x", "c@x"]), priority: 1, liveSessions: 0, state: pick(states),
        fiveHour: pick([null, 10, 96]), sevenDay: pick([null, 20, 80, 97]),
        until: pick([null, NOW + 5 * HOUR]), weekResetsAtMs: pick([null, NOW - HOUR, NOW + 7 * HOUR, NOW + 100 * HOUR]),
        tier: pick([null, "default_claude_max_5x", "default_claude_max_20x", "pro"]),
      }));
      const load = Object.fromEntries(names.map((n) => {
        const live = int(4), ended = int(3);
        return [n, { live, young: int(live + 1), ...(ended ? { ended: Array.from({ length: ended }, () => ({ startedAt: NOW - (1 + int(5)) * HOUR, endedAt: NOW - int(2) * HOUR })) } : {}) }];
      }));
      const refused = Object.fromEntries(names.filter(() => rnd() < 0.15).map((n) => [n, NOW + HOUR]));
      const priority = pick([null, 0, 2, 3, 4]), client = rnd() < 0.1;
      const got = await rust("cloud", { samples, now: NOW, rows: accounts, load, refused, priority, client, zone: "UTC" });
      // The label of the next opening is in the device's zone: compared apart from it.
      const strip = (s: string | null) => s?.replace(/ entro [a-zì]{3} \d\d:\d\d\./, " entro X.") ?? null;
      expect({ ...got, hold: strip(got.hold) }).toEqual(was("cloud"));
    }
  });

  test("the clock label of the next opening", async () => {
    const at = Date.parse("2026-12-24T03:00:00Z");
    const accounts = [{ account: "one", label: null, state: "quota", fiveHour: 99, sevenDay: 10, until: at, weekResetsAtMs: null }];
    for (const zone of ["Europe/Rome", "UTC", "America/New_York", "Asia/Kolkata"]) {
      const label = new Date(at).toLocaleString("it-IT", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: zone });
      const got = await rust("cloud", { samples: [], now: NOW, rows: accounts, load: {}, refused: {}, zone });
      expect(got.hold).toContain(`entro ${label}.`);
    }
    const file = writeHistory("brake.jsonl", randomHistory(NOW));
    await same("brake", { file, now: NOW, rows: [], priority: 4 }, null);
    await same("brake", { file, now: NOW, rows: [], priority: 1, client: true }, null);
  });

  test("the quota verdict and the weekly-limit sentence", async () => {
    for (const stdout of ['{"ok":true}', '{"ok":false,"why":"x"}', '{"ok":1}', "nope", "", "null"]) {
      await same("cloudQuota", { stdout }, was("cloud quota"));
    }
    const messages = [
      "You've hit your weekly limit · resets Nov 4, 4am (UTC)", "You've hit your monthly spend limit · x resets Nov 15, 9am (UTC)",
      "you’ve hit your weekly limit", "You've hit your weekly limit · resets Jan 2 (UTC)", "You've hit your weekly limit · resets Feb 30, 2027 at 12:15pm (utc)",
      "You've hit your weekly limit · resets Nov 4, 4am (Europe/Rome)", "You've hit your weekly limit · resets Foo 4",
      "You've hit your weekly limit · resets December 31st, 12am", "You've hit your weekly limit · resets Nov 4, 2020", "all fine", "",
    ];
    for (const message of messages) await same("weeklyLimit", { message, now: NOW }, was("weekly limit"));
  });
});

describe("transcripts", () => {
  test("calls and usage, read incrementally", async () => {
    const path = join(root, "t.jsonl");
    const check = async () => same("transcript", { path }, was("transcript"));
    await check();
    const u = (input: number) => ({ input_tokens: input, output_tokens: 7, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 200 } });
    writeFileSync(path, `${assistant("m1", u(10))}\n${assistant("m1", u(10))}\n{"type":"user","message":{"content":"usage"}}\nnot json "usage"\n`);
    await check();
    const second = assistant("m2", u(20.6), { model: "claude-opus-5-5", speed: "fast" });
    appendFileSync(path, second.slice(0, 40));
    await check();
    appendFileSync(path, second.slice(40));
    await check();
    appendFileSync(path, `\n${assistant("m3", { input_tokens: -4 }, { model: "<synthetic>" })}\n${assistant("m1", u(10))}\n`);
    await check();
    // A multi-byte character cut in two writes.
    const bytes = Buffer.from(`${assistant("m4", u(3), { cwd: "/è€" })}\n`);
    const cut = bytes.indexOf(Buffer.from("€")) + 1;
    appendFileSync(path, bytes.subarray(0, cut));
    await check();
    appendFileSync(path, bytes.subarray(cut));
    await check();
    // A model without a price: the session's per-call sum is gone.
    appendFileSync(path, `${assistant("m5", u(1), { model: "nobody" })}\n`);
    await check();
    // Replaced by a shorter file: counted again from the start.
    writeFileSync(path, `${assistant("z", u(5), { ts: "nonsense" })}\n${assistant("y", u(6))}\n`);
    await check();
    rmSync(path);
    await check();
  });

  test("a card's session and its children, never decreasing", async () => {
    const dir = join(root, "children");
    mkdirSync(dir, { recursive: true });
    const own = join(dir, "own.jsonl");
    writeFileSync(own, `${assistant("a", { input_tokens: 100, output_tokens: 1 })}\n`);
    writeFileSync(join(dir, "c1.jsonl"), `${assistant("b", { input_tokens: 1000, output_tokens: 2 }, { model: "claude-opus-5-5" })}\n`);
    writeFileSync(join(dir, "c2.jsonl"), `${assistant("c", { input_tokens: 7, output_tokens: 3 })}\n`);
    const { path } = twin(`CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, jsonl_path TEXT);
      CREATE TABLE terminal_sessions (id TEXT PRIMARY KEY, cwd TEXT, claude_session_id TEXT, parent_session_key TEXT);`, (db) => {
      db.run("INSERT INTO claude_code_sessions VALUES ('p', ?)", [own]);
      db.run("INSERT INTO terminal_sessions VALUES ('1','/w','c1','p'), ('2','/w','c2','p'), ('3','/w','gone','p'), ('4','/w','c1','other')");
    });
    const args = { db: path, sessionKey: "p", transcriptDir: dir };
    await same("dispatch", args, was("dispatch"));
    rmSync(join(dir, "c1.jsonl"));
    await same("dispatch", args, was("dispatch"));
    await same("dispatch", { ...args, sessionKey: "nobody" }, was("dispatch nobody"));
  });

  test("the files of a projects root", async () => {
    const dir = join(root, "projects-root");
    for (const file of ["-a/s1.jsonl", "-a/s1/subagents/x.jsonl", "-a/s1/subagents/y.txt", "-b/s2.jsonl", "-b/notes.md", "-a/s3/1/2/3/4/5/deep.jsonl"]) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "");
    }
    await same("listTranscripts", { root: dir }, was("list transcripts"));
  });
});

const peopleSchema = `${usageRecordsSchema}
  CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, email TEXT, remote_id TEXT);
  CREATE TABLE person_identities (person_id TEXT NOT NULL);
  CREATE TABLE devices (id TEXT PRIMARY KEY, person_id TEXT);
  CREATE TABLE org_members (person_id TEXT);
  CREATE TABLE installation_owners (person_id TEXT);
  CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL,
    author_person_id TEXT, blocks TEXT, model TEXT, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER);
  CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT NOT NULL, session_key TEXT, claude_session_id TEXT, cwd TEXT NOT NULL,
    runtime TEXT NOT NULL DEFAULT 'claude-code', model TEXT, created_at TEXT NOT NULL);`;

describe("people", () => {
  test("the request text", async () => {
    for (const content of [
      "", "  a \n\t b  ", '<messaggio da="x">one</messaggio> <messaggio da="y" id="1">two  words</messaggio> tail',
      "Richiesta del gruppo «Casa», fatta da Ann, riassunta dal bot: fai la spesa", "è".repeat(300), '<messaggio da="z">',
    ]) await same("requestText", { content }, was("request text"));
  });

  test("who spent the quota, per person and per request", async () => {
    const dir = join(root, "people-transcripts");
    mkdirSync(dir, { recursive: true });
    for (let round = 0; round < 6; round++) {
      const at = (h: number) => new Date(NOW - h * HOUR - int(HOUR)).toISOString();
      writeFileSync(join(dir, `csid${round}.jsonl`), Array.from({ length: 6 }, (_, i) =>
        assistant(`r${round}-${i}`, { input_tokens: int(5000), output_tokens: int(500), cache_read_input_tokens: int(90_000) }, { ts: at(int(20)) })).join("\n") + "\n");
      const { path } = twin(peopleSchema, (db) => {
        db.run("INSERT INTO people (id, display_name) VALUES ('ann','Ann'), ('bob','Bob')");
        db.run("INSERT INTO person_identities VALUES ('ann'), ('bob')");
        db.run("INSERT INTO devices VALUES ('d','ann')");
        for (let t = 0; t < 4; t++) db.run("INSERT INTO topics (id, name, session_key, provider) VALUES (?, ?, ?, ?)", [`t${t}`, `Chat ${t}`, `sk${t}`, t < 3 ? "topics" : "claude-code"]);
        db.run("INSERT INTO subagents VALUES ('s1','sk0','sub1',NULL,'/w','topics',NULL,?), ('s2','sk1',NULL,?,'/w','claude-code',NULL,?), ('s3','sub1','sub2',NULL,'/w','topics',NULL,?)",
          [at(10), `csid${round}`, at(9), at(5)]);
        const sks = ["sk0", "sk1", "sk2", "sk3", "sub1", "sub2"];
        for (let i = 0; i < 60; i++) {
          const sk = pick(sks), user = rnd() < 0.4;
          const blocks = pick([null, null, '[{"kind":"dispatched-envelope"}]', '[{"kind":"subagent-result"}]', '[{"kind":"scheduled-job"}]']);
          db.run(`INSERT INTO messages (id, session_key, role, content, timestamp, author_person_id, blocks, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens, cache_creation_tokens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [`m${i}`, sk, user ? "user" : "assistant", `request ${i % 7}`, at(int(40)), user ? pick(["ann", "bob", "cid", null]) : null, user ? blocks : null,
            user ? null : int(100_000), user ? null : int(3000), user ? null : int(60_000), user ? null : int(9000)]);
        }
        for (let i = 0; i < 12; i++) {
          db.run(`INSERT INTO usage_records (timestamp, session_key, model, author_person_id, purpose, label, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, measured)
            VALUES (?, ?, 'x', ?, ?, ?, ?, ?, ?, ?, ?)`, [NOW - int(30) * HOUR, pick(sks), pick(["ann", null, null]), pick(["subagent", "title", null]), pick(["  Label ", "", null]), int(9000), int(900), int(3000), int(100), rnd() < 0.9 ? 1 : 0]);
        }
      });
      const history = round === 5 ? join(root, "no-history") : writeHistory(`people-${round}.jsonl`, randomHistory(NOW));
      const days = pick([1, 7, 0.5]);
      const persons = ["ann", "bob", null, "nobody"];
      const channelOnly = was<string[]>("channel only");
      await same("people", { db: path, days, now: NOW, history, transcriptDir: dir, persons, channelOnly }, was("people"));
    }
  });
});

const quotaSchema = `${peopleSchema}
  CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, abs_path TEXT NOT NULL);
  CREATE TABLE system_chats (topic_id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assigned_topic_id TEXT, chat_id TEXT, channel_topic_id TEXT, archived INTEGER NOT NULL DEFAULT 0,
    node_run_id TEXT, updated_at TEXT NOT NULL DEFAULT '', agent_tokens INTEGER NOT NULL DEFAULT 0, agent_cache_read_tokens INTEGER NOT NULL DEFAULT 0, agent_cost_cents INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE agent_spend (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, at TEXT NOT NULL, cents INTEGER NOT NULL);
  CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, topic_id TEXT);
  CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT NOT NULL);
  CREATE TABLE app_settings (id INTEGER PRIMARY KEY, quota_default_limit REAL, quota_default_unit TEXT);
  CREATE TABLE project_quota (project_id TEXT PRIMARY KEY, limit_24h_pct REAL, limit_none INTEGER NOT NULL DEFAULT 0, limit_unit TEXT, continued_until_pct REAL, paused_at TEXT, hold_until INTEGER, updated_at TEXT NOT NULL);`;

const folders = () => {
  const w = foldersAt(join(root, `ws-${++dbs}`));
  // A project's id is a hash of its folder, which is born with the run.
  for (const [name, path] of Object.entries(w.dirs)) roots[`id of ${name}`] = w.ids[path]!;
  return w;
};

function seedProjects(db: Database, w: ReturnType<typeof folders>) {
  for (const [name, path] of [["alpha", w.dirs.alpha], ["beta", w.dirs.beta], ["agent", w.dirs.agent]] as const) {
    db.run("INSERT INTO projects (id, slug, path, archived) VALUES (?, ?, ?, ?)", [w.ids[path]!, name, path, name === "beta" && rnd() < 0.3 ? 1 : 0]);
  }
  db.run("INSERT INTO worktrees (id, project_id, abs_path) VALUES ('w', ?, ?)", [w.ids[w.dirs.alpha]!, w.dirs.tree]);
  db.run("INSERT INTO app_settings VALUES (1, ?, ?)", [pick([null, 25, -1]), pick([null, "currency", "points", "bad"])]);
}

describe("projects", () => {
  test("folders fold onto projects", async () => {
    const w = folders();
    const { path } = twin(quotaSchema, (db) => seedProjects(db, w));
    const asked = [w.dirs.alpha, `${w.dirs.alpha}/`, join(w.dirs.alpha, "src"), w.dirs.tree, w.dirs.gone, w.dirs.loose, `${w.dirs.outside}/`, homedir(), join(w.base, "trees", "nobody", "x")];
    for (const d of asked) w.ids[d.replace(/\/+$/, "")] = projectIdForPath(d.replace(/\/+$/, ""));
    // Ids of the folders asked beyond the named ones.
    asked.forEach((d, i) => { if (!Object.values(roots).includes(w.ids[d.replace(/\/+$/, "")]!)) roots[`id of asked ${i}`] = w.ids[d.replace(/\/+$/, "")]!; });
    await same("folders", { db: path, home: homedir(), worktreesRoot: w.worktreesRoot, ids: w.ids, folders: asked }, was("folders"));
  });

  test("the weekly quota per project, with its limits", async () => {
    for (let round = 0; round < 8; round++) {
      const w = folders();
      const transcripts = join(w.base, "transcripts");
      mkdirSync(transcripts, { recursive: true });
      const at = () => new Date(NOW - int(8 * 24) * HOUR - int(HOUR)).toISOString();
      const models = ["claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5", "nobody", null];
      const files = ["own", "child", "outside", "loose"].map((name) => {
        const path = join(transcripts, `${name}.jsonl`);
        const cwd = () => pick([w.dirs.alpha, w.dirs.loose, w.dirs.tree]);
        writeFileSync(path, Array.from({ length: 10 }, (_, i) =>
          assistant(`${round}-${name}-${i}`, { input_tokens: int(5000), output_tokens: int(500), cache_read_input_tokens: int(200_000), cache_creation_input_tokens: int(5000) },
            { ts: at(), cwd: cwd(), model: pick(models) ?? undefined })).join("\n") + "\n");
        utimesSync(path, NOW / 1000, NOW / 1000);
        return { path, sessionId: name, nested: name === "child" && rnd() < 0.5, mtimeMs: statSync(path).mtimeMs };
      });
      const { path } = twin(quotaSchema, (db) => {
        seedProjects(db, w);
        const paths = [w.dirs.alpha, w.dirs.beta, w.dirs.tree, w.dirs.agent, w.dirs.loose, null];
        for (let t = 0; t < 6; t++) {
          db.run("INSERT INTO topics (id, name, session_key, provider, project_path, model, icon) VALUES (?, ?, ?, 'topics', ?, ?, ?)",
            [`t${t}`, `Chat ${t}`, `sk${t}`, pick(paths), pick(models), pick([null, "Discord", "Star"])]);
        }
        db.run("INSERT INTO system_chats VALUES ('t1','task','x'), ('t2','other','x')");
        db.run("INSERT INTO tasks (id, project_id, assigned_topic_id) VALUES ('k1', ?, 't1')", [w.ids[w.dirs.beta]!]);
        db.run("INSERT INTO tasks (id, project_id, channel_topic_id, node_run_id, updated_at, agent_tokens, agent_cache_read_tokens) VALUES ('k2', ?, 't3', 'n', ?, 5000, 90000)", [w.ids[w.dirs.alpha]!, at()]);
        db.run("INSERT INTO tasks (id, project_id, node_run_id, updated_at, agent_cost_cents) VALUES ('k3', 'ghost', 'n', ?, 4)", [at()]);
        db.run("INSERT INTO agent_spend (task_id, at, cents) VALUES ('k3', ?, 12), ('k3', ?, 0)", [at(), at()]);
        db.run("INSERT INTO subagents VALUES ('s1','sk1','sub1',NULL,?,'topics','claude-haiku-5-5',?), ('s2','sk0',NULL,'child',?,'claude-code',NULL,?)", [w.dirs.alpha, at(), w.dirs.loose, at()]);
        db.run("INSERT INTO claude_code_sessions VALUES ('sk4','own')");
        for (let i = 0; i < 50; i++) {
          db.run(`INSERT INTO messages (id, session_key, role, timestamp, model, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`, [`m${i}`, pick(["sk0", "sk1", "sk2", "sk3", "sub1"]), at(), pick(models), int(300_000), int(3000), int(200_000), int(9000), int(9000)]);
        }
        for (let i = 0; i < 10; i++) {
          db.run(`INSERT INTO usage_records (timestamp, session_key, topic_id, model, purpose, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, project_path)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [NOW - int(8 * 24) * HOUR, pick(["sk0", "sub1", "side-call"]), pick(["t0", "t3", null]), pick(models.filter(Boolean)), pick(["subagent", "title"]), int(9000), int(900), int(4000), int(100), pick([w.dirs.alpha, w.dirs.loose, null, ""])]);
        }
        db.run("INSERT INTO project_quota (project_id, limit_24h_pct, limit_none, limit_unit, updated_at) VALUES (?, ?, ?, ?, 'x')",
          [w.ids[w.dirs.alpha]!, pick([null, 20, 500]), rnd() < 0.3 ? 1 : 0, pick([null, "pct", "points", "currency"])]);
      });
      // Every folder a call can name, so the fake hands out Bun's ids.
      const history = round === 7 ? join(root, "no-history") : writeHistory(`quota-${round}.jsonl`, randomHistory(NOW));
      const bunResult = was("project quota");
      await same("projectQuota", { db: path, now: NOW, history, files, home: homedir(), worktreesRoot: w.worktreesRoot, ids: w.ids, newestOpus: "claude-opus-5-6" }, bunResult);
    }
  });

  test("a limit is stored and read the same", async () => {
    const w = folders();
    const { path } = twin(quotaSchema, (db) => seedProjects(db, w));
    const id = w.ids[w.dirs.alpha]!, agent = w.ids[w.dirs.agent]!;
    const steps: any[] = [
      { id }, { id: agent }, { id, set: 20 }, { id }, { id, set: 500, unit: "currency" }, { id }, { id, set: null }, { id },
      { id, set: 5, unit: "points" }, { id }, { id: agent, set: 10, unit: "pct" }, { id: agent },
    ];
    const bunOut = was("limits");
    await same("limits", { db: path, ids: w.ids, steps }, bunOut);
    const q = "SELECT project_id, limit_24h_pct, limit_none, limit_unit, continued_until_pct FROM project_quota ORDER BY project_id";
    expect(rows(path, q)).toEqual(was("limit rows"));
  });
});

describe("card actions", () => {
  test("classified, recorded and backfilled alike, broken escapes included", async () => {
    const { path } = twin(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT);
      CREATE TABLE task_comments (task_id TEXT, created_at TEXT);
      CREATE TABLE card_actions (at INTEGER NOT NULL, task_id TEXT, project_id TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(at, task_id, kind));`, (db) => {
      db.run("INSERT INTO tasks VALUES ('aaaaaaaa-1111','p1'), ('aaaaaaaa-2222','p2'), ('bbbbbbbb-1','p1')");
      db.run("INSERT INTO projects VALUES ('p1','/one')");
      db.run("INSERT INTO task_comments VALUES ('bbbbbbbb-1','2026-11-26T11:00:00.250Z'), ('gone','2026-11-26T11:00:00.250Z'), ('bbbbbbbb-1','2020-01-01T00:00:00.000Z')");
    });
    const requests: [string, string, number, number][] = [
      ["GET", "/api/boards/p1/tasks", 200, 1], ["POST", "/api/boards/p1/tasks", 201, 2], ["get", "/api/boards/p1/tasks/bbbbbbbb", 200, 3],
      ["PATCH", "/api/boards/p%201/tasks/bbbbbbbb-1/land", 200, 4], ["GET", "/api/boards/p9/tasks/aaaaaaaa", 200, 5], ["GET", "/api/all-boards/tasks/aaaaaaaa", 200, 6],
      ["GET", "/api/all-boards/tasks/by-topic", 200, 7], ["DELETE", "/api/all-boards/tasks/bbbbbbbb-1/peek", 204, 8], ["GET", "/api/boards/p1", 200, 9],
      ["POST", "/api/boards/p1/tasks/bbbbbbbb", 500, 10], ["GET", "/api/other", 200, 11], ["POST", "/api/boards/%zz/tasks", 200, 12], ["PUT", "/api/boards/p1/tasks/nope", 200, 13],
    ];
    const log = [
      "2026-11-26T10:00:00.000Z [HTTP] x GET /api/boards/p1/tasks/bbbbbbbb 200 3ms", "2026-11-26T10:00:01.000Z [HTTP] x GET /api/boards/p1/tasks/bbbbbbbb 404 3ms",
      "junk", "2000-01-01T10:00:00.000Z [HTTP] x POST /api/boards/p1/tasks 200 1ms",
    ];
    const since = NOW - 100 * HOUR;
    await same("cards", { db: path, requests, log, since }, was("cards"));
  });
});

describe("budgets", () => {
  test("whose week a turn spends", async () => {
    const home = "/home/u", agent = "/home/u/.topics/agents/j";
    const { path } = twin(`CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT);
      CREATE TABLE subagents (id TEXT, session_key TEXT, parent_session_key TEXT, cwd TEXT);
      CREATE TABLE topics (session_key TEXT, project_path TEXT);
      CREATE TABLE terminal_sessions (id TEXT, parent_session_key TEXT);`, (db) => {
      db.run("INSERT INTO topics VALUES ('jarvis', ?), ('real', '/srv/real'), ('cont', '/home/u/Projects'), ('loop', NULL)", [agent]);
      db.run("INSERT INTO subagents VALUES ('s1','c1','jarvis','/srv/asked'), ('s2','c2','real',?), ('s3','c3','c3','/home/u')", [agent]);
      db.run("INSERT INTO terminal_sessions VALUES ('term','real'), ('loop','loop')");
    });
    const keys = [null, "", "jarvis", "real", "cont", "loop", "c1", "s1", "c2", "c3", "term", "nobody"];
    const folders = [null, "", home, `${home}/Projects`, agent, "/srv/a", "/srv/coord/x", "/srv/coord"];
    process.env.TOPICS_COORDINATOR_FOLDERS = "/srv/coord/, /srv/other";
    const cases = Array.from({ length: 200 }, () => ({ sessionKey: pick(keys), fallback: pick(folders), launcher: pick(folders), target: pick(folders) }));
    // `boardTaskForSession` needs the board's own tables: without them it answers nothing on both sides.
    const bunOut = was("budget");
    await same("budget", { db: path, cases, coordinators: process.env.TOPICS_COORDINATOR_FOLDERS }, bunOut);
    delete process.env.TOPICS_COORDINATOR_FOLDERS;
  });

  test("the hub's budgets, the answers to the brake and the seed", async () => {
    const answers = {
      "project-settings": { defaults: { budgetPct: "12" }, projects: { alpha: { budgetPct: 5, match: ["-srv-alpha", 3, ""], client: true }, low: { priority: "bassa" }, zero: { budgetPct: 0 } } },
      live: { projects: [{ name: "alpha", claude: 7 }, { name: "low", claude: "3.5" }, { name: "solo", claude: 30, priority: "bassa" }, { name: 3, claude: 1 }, { name: "nan", claude: "x" }] },
      projects: { pool: { sinceMs: NOW - 20 * 86_400_000 } },
    };
    const { path } = twin(`CREATE TABLE hub_budget_overrides (project TEXT PRIMARY KEY, raised_pct REAL, raised_until INTEGER, pass_once INTEGER NOT NULL DEFAULT 0, pass_until INTEGER, updated_at TEXT NOT NULL);`);
    // Far ahead of any run: what is raised until then stays raised when the case is replayed.
    const t = Date.parse("2100-01-05T12:00:00Z"), until = t + 3_600_000;
    const steps: any[] = [
      { do: "over", folder: "/srv/alpha" }, { do: "over", folder: "/srv/low" }, { do: "over", folder: "/x/solo/y" }, { do: "over", folder: "/none" }, { do: "over", folder: null },
      { do: "allow", name: "alpha", at: t }, { do: "pass", name: "alpha", at: t }, { do: "pass", name: "alpha", at: t }, { do: "allow", name: "alpha", at: t }, { do: "pass", name: "alpha", at: t + 7_200_000 },
      { do: "raise", name: "alpha", pct: 50, until }, { do: "over", folder: "/srv/alpha" }, { do: "stop", name: "alpha" }, { do: "over", folder: "/srv/alpha" }, { do: "pass", name: "ghost", at: t },
      { do: "token", folder: "x -srv-alpha y" }, { do: "token", folder: "low" }, { do: "weekEnd", at: t }, { do: "seed", name: "alpha" }, { do: "seed", name: "brand new" }, { do: "seed", name: "" },
    ];
    const bunOut = was("hub");
    await same("hub", { db: path, answers, steps }, bunOut);
    const q = "SELECT project, raised_pct, raised_until, pass_once, pass_until FROM hub_budget_overrides ORDER BY project";
    expect(rows(path, q)).toEqual(was("hub rows"));
  });
});

describe("what a turn records", () => {
  test("usage, shares and cents", async () => {
    const count = () => pick([undefined, 0, 1234, 200_000, "12"]);
    for (let i = 0; i < 400; i++) {
      const usage = rnd() < 0.05 ? pick([undefined, "x", 5]) : {
        ...(rnd() < 0.5 ? { input_tokens: count() } : rnd() < 0.5 ? { inputTokens: count() } : { prompt_tokens: count() }),
        ...(rnd() < 0.5 ? { output_tokens: count() } : { completion_tokens: count() }),
        ...(rnd() < 0.6 ? { cacheRead: int(100_000), cacheCreation: int(9000), cacheCreation1h: int(12_000) } : {}),
        ...(rnd() < 0.15 ? { costUsd: rnd() * 3 } : {}),
      };
      const message = { usage, ...(rnd() < 0.4 ? { model: pick([...MODELS, 7]) } : {}), ...(rnd() < 0.3 ? { text: "hi" } : { content: pick(["c", [{ type: "text", text: "a" }, { type: "x" }, { type: "text", text: "b" }], 3]) }) };
      const liveCalls = rnd() < 0.2 ? [{ inputTokens: int(90_000), outputTokens: int(100), cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0 }] : [];
      const liveModel = pick([null, "claude-opus-5-5", ""]), overrideModel = pick([null, "claude-haiku-5-5"]);
      await same("turnCapture", { message, liveCalls, liveModel, overrideModel }, was("turn capture"));
    }
  });
});
