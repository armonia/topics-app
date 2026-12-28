/**
 * The `nodes` area in Rust against the Bun code on the same inputs.
 *
 *   cargo build --manifest-path native/server-fleet/Cargo.toml
 *   bun test ./native/server-fleet/parity/nodes.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeClient, isNodeError, normalizeNodeBaseUrl, tokenFromSetCookie, assertRunBodyFits } from "../../../server/services/node-client";
import { heldMemory, swapVerdict, swapSigns, swapReasonIt, formatMemorySignalLine, signed, parseSwapUsedMB, parseSwapTotalMB, type MemSample } from "../../../server/services/mem-signal";
import { memoryOwnersLogField } from "../../../server/services/memory-owners";
import { nodeRunDescription, withNodeRunLanguage } from "../../../server/services/node-run-brief";
import { languageDirective } from "../../../server/lib/topics-agent-prompt";
import { observeRun, type StallWatch } from "../../../server/services/node-run-stall";
import { finalizeOrphanTool } from "../../../server/lib/orphan-tool-sweep";
import { planOrphanPark, formatOrphanParkPlan } from "../../../server/lib/orphan-park-policy";
import { topicIsNodeRun } from "../../../server/lib/node-run-create-gate";
import { runStayLocalSweep } from "../../../server/services/stay-local-sweep";
import { createSilentNodeCure, pausedBoardNotes } from "../../../server/services/topics-check-silent-nodes";
import { purgeOrphanTopicRefs, purgeArchivedBrowserPanes, dropArchivedBrowserPanesInDb } from "../../../server/services/ui-state-orphan-cleanup";
import { finalizeOrphanedRunningTools } from "../../../server/lib/boot-orphan-tools";
import { usableCacheDir } from "../../../server/lib/disk-space-entries";
import { pickOrphans } from "../../../server/lib/offload-orphans";
import { decodeCol } from "../../../shared/message-blob";
import { startDriver } from "./nodes";

const root = realpathSync(mkdtempSync(join(tmpdir(), "nodes-parity-")));
const driver = startDriver();
const servers: Array<{ stop: (force?: boolean) => void }> = [];

afterAll(async () => {
  await driver.stop();
  for (const s of servers) s.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** What JSON keeps of a value: how the Rust answer arrives. */
const plain = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));

// --- the node client, against a scripted node

interface Scripted { status?: number; headers?: Record<string, string> | [string, string][]; body?: string | Uint8Array; delayMs?: number }
let script: (path: string, n: number) => Scripted = () => ({});
let seen: unknown[] = [];

const node = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const headers = Object.fromEntries(["user-agent", "accept", "cookie", "content-type", "x-topics-delegated-capability"].map((h) => [h, req.headers.get(h)]));
    seen.push({ method: req.method, path: url.pathname + url.search, headers, body: await req.text() });
    const s = script(url.pathname, seen.length);
    if (s.delayMs) await Bun.sleep(s.delayMs);
    return new Response(s.body ?? "{}", { status: s.status ?? 200, headers: s.headers ?? { "content-type": "application/json" } });
  },
});
servers.push(node);
const base = `http://127.0.0.1:${node.port}`;

const bunClient = (timeoutMs?: number) => createNodeClient({
  fetch: (u, i) => fetch(u, i), now: () => Date.now(), wait: () => Bun.sleep(1), version: "9.9.9", hostname: "parity-host",
  ...(timeoutMs ? { timeoutMs, deliveryTimeoutMs: timeoutMs } : {}),
});

async function bunOutcome(method: string, input: any, timeoutMs?: number): Promise<any> {
  const c = bunClient(timeoutMs) as any;
  const stringArg = method === "pairRequest" ? input.baseUrl : undefined;
  try {
    let out = method === "openDelegatedRequest" ? await c[method](input.baseUrl, input.body) : await c[method](stringArg ?? input);
    if (method === "createRun") out = { runId: out.runId };
    if (method === "fetchBundle" && out.empty === false) out = { empty: false, bytes: [...out.bytes] };
    if (method === "fetchMedia" && out) out = [...out];
    return { ok: plain(out) };
  } catch (e) {
    if (!isNodeError(e)) return { error: { reason: "other" } };
    return { error: { reason: e.reason, message: e.message, status: e.status } };
  }
}

/** A thrown fetch and an unreadable body carry the runtime's own words: compare up to them. */
function comparable(o: any) {
  if (!o.error?.message) return o;
  const { status } = o.error;
  let message: string = o.error.message.replace(/\(.*?(JSON|at line|column|EOF).*\)/s, "(…)").replace(/body is not JSON \(.*\)/s, "body is not JSON");
  if (status === null && o.error.reason !== "payload_too_large") message = message.slice(0, message.indexOf(":"));
  return { error: { ...o.error, message } };
}

async function both(method: string, input: any, timeoutMs?: number) {
  seen = [];
  const bun = await bunOutcome(method, input, timeoutMs);
  const bunSeen = seen;
  seen = [];
  const rust = await driver.request({ op: "client", method, input, timeoutMs });
  const rustSeen = seen;
  expect(comparable(rust)).toEqual(comparable(bun));
  expect(rustSeen).toEqual(bunSeen);
  return bun;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Scripted =>
  ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const call = { baseUrl: base, token: "tok-0123456789abcdef", runId: "run 1/é" };
const delegation = { capabilityId: "cap-1", subjectPersonId: null, subjectDeviceId: "d" };

describe("node client", () => {
  test("every HTTP refusal gets the same name, status and words", async () => {
    const answers: Array<[number, unknown]> = [
      [403, { error: "host not allowed" }], [400, { code: "host_not_allowed", error: "x" }], [404, { error: "no_such_repo" }],
      [400, { code: "branch_unreachable" }], [401, {}], [403, { error: "revoked" }], [413, {}], [404, { error: "nope" }],
      [409, { code: "project_paused" }], [409, { code: "blocks_live_dependent" }], [400, { code: "invalid_task_model", error: "bad" }],
      [400, {}], [422, { error: 5 }], [500, { error: { a: 1 } }], [502, "not json"], [409, { error: "stale_primary_epoch" }], [500, null], [500, [1]],
    ];
    for (const [status, body] of answers) {
      script = () => ({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
      await both("readRun", call);
      await both("createRun", { ...call, body: { originTaskId: "t", text: "x" } });
    }
  });

  test("a run report is read field by field", async () => {
    const reports: unknown[] = [
      {},
      { status: "review", dispatchState: "queued", dispatchError: 4, comments: [{ id: "1", media: ["a", 2], content: "é" }, { id: "2", media: "x" }, "ab", 7], deliveryBranch: "b", deliveryCommit: "c", baseSha: "s", stat: { files: 1 }, reason: "r", archived: true, requires: ["tool:git"], usage: { tokens: 10.9, cacheReadTokens: -1, costCents: "3" }, aliveAt: 123.5 },
      { usage: [], comments: {}, archived: "yes", stat: 0 },
      { comments: [null] },
      null,
      [],
      "not json {",
    ];
    for (const r of reports) {
      script = () => ({ body: r === "not json {" ? (r as string) : JSON.stringify(r) });
      await both("readRun", { ...call, since: "2026-01-02T03:04:05.000Z", delegation });
    }
  });

  test("pairing", async () => {
    const cookie = { "set-cookie": "topics_device=abc.def-123; Path=/; HttpOnly" };
    for (const s of [json({ requestId: "r", claim: "c", code: "1234" }), json({ requestId: "r", claim: "c", code: "1", name: "pc", expiresInMs: 5 }), json({ requestId: 1 }), json(null), { body: "<html>" }] as Scripted[]) {
      script = () => s;
      await both("pairRequest", { baseUrl: base });
      await both("openDelegatedRequest", { baseUrl: base, body: { purpose: "catalog", repositoryKey: "k", originMachineId: "m" } });
    }
    const wait = { baseUrl: base, requestId: "r 1", claim: "c&d", maxPolls: 2 };
    for (const s of [json({ state: "approved", name: "pc" }, 200, cookie), json({ state: "approved" }), json({ state: "denied" }), json({ state: "expired" }), json({ state: "pending" }), { body: "x" }, json(null), json({ error: "boom" }, 500)] as Scripted[]) {
      script = () => s;
      await both("pairWait", wait);
    }
    script = () => json({ state: "pending" });
    await both("pairWait", { baseUrl: base, requestId: "r", claim: "c", expiresInMs: 0 });
  });

  test("delegated requests", async () => {
    const cookie = { "set-cookie": "a=1, topics_device=tok; Path=/" };
    const input = { baseUrl: base, requestId: "r/1", claim: "c d" };
    for (const s of [
      json({ state: "pending" }), json({ state: "revoked" }), json({ state: "weird" }), json({ state: ["active"] }), json({ state: ["approved"] }), json({}),
      json({ state: "approved" }), json({ state: "approved", models: ["m", 1], expiresAt: 9 }), json({ state: "approved", authorizationId: "a" }, 200, cookie),
      json({ state: "approved", models: [] }, 200, cookie), json(null), { body: "x" },
    ] as Scripted[]) {
      script = () => s;
      await both("claimDelegatedRequest", input);
    }
    script = () => json({});
    await both("acknowledgeDelegatedRequest", input);
    await both("revokeDelegatedRequest", { baseUrl: base, requestId: "r", token: "t0ken", capabilityId: "cap", claim: "c" });
    await both("revokeDelegatedRequest", { baseUrl: base, requestId: "r" });
    await both("cancelRun", { ...call, delegation });
    script = () => json({ error: "gone" }, 404);
    await both("cancelRun", call);
  });

  test("runs, bundles and media", async () => {
    const body = { originTaskId: "t", originUrl: "u", text: "x", description: "d", model: null, effort: null, baseBranch: "b" };
    for (const s of [json({ runId: "R" }), json({ runId: "" }), json({}), json({ error: "big" }, 413), json(null), { body: "x" }] as Scripted[]) {
      script = () => s;
      await both("createRun", { ...call, body });
      await both("createRun", { ...call, body, delegation });
    }
    for (const s of [
      json({ empty: true }), json({ empty: false }), { body: "x", headers: { "content-type": "Application/JSON; charset=utf-8" } },
      { body: new Uint8Array([0, 1, 255]), headers: { "content-type": "application/octet-stream" } },
      { body: Bun.gzipSync(new TextEncoder().encode("zipped bundle")), headers: { "content-type": "application/octet-stream", "content-encoding": "gzip" } },
    ] as Scripted[]) {
      script = () => s;
      await both("fetchBundle", call);
    }
    for (const status of [200, 403, 404, 500, 401]) {
      script = () => ({ status, body: "bytes" });
      await both("fetchMedia", { ...call, path: "/a b/é?.png" });
    }
  });

  test("version, worktrees, providers", async () => {
    for (const v of [
      {}, { version: "2.0.0", worktreeStandard: 1, hostname: "  pc\u0007 ", freeMemoryMb: 10, freeDiskGb: -1, cpuBusyPercent: 101, resourceReport: 1 },
      { version: "", worktreeStandard: true, hostname: "h".repeat(300), freeMemoryMb: "1", cpuBusyPercent: 100, hostnameX: 1 }, null,
    ]) {
      script = () => json(v);
      await both("readVersion", call);
    }
    for (const v of [{}, { summary: { a: 1 }, entries: [1] }, { summary: 3, entries: "x" }, null]) {
      script = () => json(v);
      await both("worktreeSummary", call);
      await both("worktreeSummary", { ...call, list: true });
    }
    for (const v of [{}, { dryRun: true, before: { a: 1 }, after: null }, null]) {
      script = () => json(v);
      await both("putWorktreePolicy", { ...call, policy: { maxAgeDays: 3 } });
      await both("putWorktreePolicy", { ...call, policy: { maxAgeDays: 3 }, dryRun: true });
      await both("worktreeGc", { ...call, dryRun: true });
    }
    const providers = [
      { name: "claude-code", status: "ready", models: ["a", "b", 3, "a"] }, { name: "codex", status: "ready", models: ["c"] },
      { name: "claude-code-docker", status: "off", models: ["z"] }, { name: 4, status: "ready" }, null,
    ];
    for (const v of [{}, { providers }, { providers: "x" }, null]) {
      script = () => json(v);
      await both("codingModels", call);
      await both("codingRuntimes", call);
    }
  });

  test("redirects, deadlines and a node that is not there", async () => {
    script = (path) => path === "/api/version" ? { status: 302, headers: { location: "/moved" }, body: "" } : json({ version: "1" });
    await both("readVersion", call);
    script = (path) => path.endsWith("/runs") ? { status: 303, headers: { location: "/moved" }, body: "" } : json({ runId: "R" });
    await both("createRun", { ...call, body: { originTaskId: "t" } });
    script = () => ({ delayMs: 400 });
    await both("readRun", call, 50);
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const dead = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    expect((await both("readRun", { ...call, baseUrl: dead })).error.reason).toBe("unreachable");
    expect((await both("readRun", { ...call, baseUrl: "not a url" })).error.reason).toBe("unreachable");
  });

  test("a certificate nobody signed is not a dead cable", async () => {
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stderr: "ignore" });
    expect(made.exitCode).toBe(0);
    const tls = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") }, fetch: () => new Response("{}") });
    servers.push(tls);
    expect((await both("readRun", { ...call, baseUrl: `https://127.0.0.1:${tls.port}` })).error.reason).toBe("tls_untrusted");
  });

  test("urls, cookies and the size of a run body", async () => {
    const urls = [" http://h:80/a/// ", "https://H.example:443", "HTTP://h:81/x?q=1#f", "ftp://h", "h:1", "", "  ", 7, null, "http://[::1]:5/b/", "http://é.example/ü", "http://u:p@h/x", "http://h/a/../b"];
    expect(await driver.request({ op: "normalizeUrl", values: urls })).toEqual(urls.map((u) => normalizeNodeBaseUrl(u)));
    const cookies = ["topics_device=a.b; Path=/", "x=1, topics_device=t2", "xtopics_device=no", "topics_device=", "a=1;topics_device=no", "topics_device=t,more"];
    expect(await driver.request({ op: "cookie", values: cookies })).toEqual(cookies.map((c) => tokenFromSetCookie(new Headers([["set-cookie", c]]))));
    for (const [body, limit] of [[{ a: "é".repeat(10) }, 20], [{ branchBundle: "x".repeat(50), a: 1 }, 40], [{ branchBundle: 5 }, 100], [{ a: 1 }, 7]] as const) {
      let bun: string | null = null;
      try { assertRunBodyFits(body, limit); } catch (e) { bun = (e as Error).message; }
      expect(await driver.request({ op: "bodyFits", body, limit })).toEqual(bun);
    }
  });
});

// --- pure rules

/** A deterministic generator: the same cases at every run. */
function random(seed: number) {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

describe("memory signal", () => {
  test("the same verdicts and the same lines on random windows", async () => {
    const r = random(7);
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    for (let round = 0; round < 400; round++) {
      const now = 1_700_000_000_000;
      const count = Math.floor(r() * 18);
      let at = now - Math.floor(r() * 40_000);
      let swapins = 1000 + Math.floor(r() * 1000);
      const samples: MemSample[] = [];
      for (let i = 0; i < count; i++) {
        samples.unshift({
          at,
          availGB: r() < 0.05 ? null : pick([3.25, 0.25, 14.5, 5.05, r() * 16]),
          swapins: r() < 0.05 ? null : swapins,
          compressorPages: Math.floor(r() * 500_000),
          pageSize: 16384,
          swapUsedMB: pick([0, 15_000, 15_500.5, r() * 16_000, null]),
          swapTotalMB: pick([16384, 0, null, 16384]),
          pressureLevel: pick([1, 2, 4, null, undefined]),
          load1: r() * 30,
        });
        swapins -= pick([0, 100, 2000, 5000, -10]);
        at -= pick([10_000, 10_000, 15_000, 31_000, 5_000]);
      }
      const measurable = r() > 0.1;
      const heaviest = pick([null, 1.25, 0.05]);
      const held = heldMemory(samples, now, measurable);
      const swap = swapVerdict(samples, now);
      const line = formatMemorySignalLine({ at: now, held, swap, latest: samples.at(-1) ?? null, inFlight: 1, checkRuns: 2, heaviestCheckGB: heaviest, frozenGB: heaviest });
      const rust = await driver.request({ op: "memory", samples, now, measurable, heaviest, owners: memoryOwnersLogField([]) });
      expect(rust).toEqual(plain({ held, swap, signs: swapSigns(swap), reason: swapReasonIt(swap), line }));
    }
  });

  test("signed numbers round as toFixed does, and sysctl is read the same", async () => {
    const values = [0, -0, 0.05, -0.05, 0.25, -0.25, 1.005, 2.5, 9.95, -9.99, 0.04, -0.04, 1e21, null, 123456.75];
    for (const digits of [0, 1, 2]) {
      expect(await driver.request({ op: "signed", values, digits })).toEqual(values.map((v) => signed(v, digits)));
    }
    for (const text of ["total = 11264.00M  used = 10030.25M  free = 1233.75M", "total = 0.00M  used = 0.00M", "used = 1.2.3M", "nothing"]) {
      expect(await driver.request({ op: "parseSwap", text })).toEqual([parseSwapUsedMB(text), parseSwapTotalMB(text)]);
    }
  });
});

test("the brief a node receives", async () => {
  const comment = (author: string, kind: string, content: string, n: number, media?: string[]) =>
    ({ author, kind, content, createdAt: `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`, ...(media ? { media } : {}) });
  const long = "é😀 word ".repeat(600);
  const threads = [
    [],
    [comment("system", "service", "noise", 1), comment("system", "comment", "noise", 2)],
    [comment("user", "comment", " please ", 1, ["/a"]), comment("agent:abc", "comment", long, 2), comment("agent:abc", "comment", long, 3)],
    [comment("agent:a", "delivery", "done", 1), comment("user", "comment", long, 2), comment("user", "comment", "see above", 3)],
    [comment("user", "comment", long, 0), comment("user", "comment", long, 1), comment("agent:a", "delivery", long, 2), comment("user", "comment", long.repeat(4), 3), comment("user", "comment", long.repeat(4), 4)],
    Array.from({ length: 12 }, (_, i) => comment("user", "comment", "x".repeat(1500), i)),
  ];
  for (const thread of threads) {
    for (const [description, lang] of [["do it", "it"], ["", "auto"], [null, "en"]] as const) {
      const bun = withNodeRunLanguage(nodeRunDescription(description, thread as never), lang);
      // The fake of the Rust side writes the directive as `<lang>`.
      const expected = lang === "auto" ? bun : bun.replace(languageDirective(lang), `<${lang}>`);
      const rust = await driver.request({ op: "brief", description, thread, lang });
      // Where a cut splits a surrogate pair Bun keeps the half and Rust writes U+FFFD.
      expect(rust).toEqual(expected.toWellFormed());
    }
  }
});

test("a run that answers and never moves", async () => {
  const r = random(3);
  const H = 3_600_000;
  for (let round = 0; round < 60; round++) {
    let now = 1_700_000_000_000;
    const launchedAt = r() < 0.5 ? now - Math.floor(r() * 20 * H) : null;
    const comments: unknown[] = [];
    const polls = [];
    for (let i = 0; i < 8; i++) {
      now += Math.floor(r() * 3 * H);
      if (r() < 0.2) comments.push({ id: `c${i}`, createdAt: new Date(now - H).toISOString() });
      polls.push({ now, launchedAt, report: { status: r() < 0.9 ? "in_progress" : "review", dispatchState: null, comments: [...comments], deliveryCommit: null, usage: r() < 0.5 ? { tokens: r() < 0.8 ? 1 : i, costCents: 2 } : null, aliveAt: r() < 0.3 ? now - Math.floor(r() * H) : null } });
    }
    let watch: StallWatch | undefined;
    const bun = polls.map((p) => {
      const out = observeRun(watch, p.report as never, { now: p.now, launchedAt: p.launchedAt });
      watch = out.watch;
      return out;
    });
    expect(await driver.request({ op: "stall", polls })).toEqual(plain(bun));
  }
});

test("hanging tool rows and the park plan", async () => {
  const tools = [
    null, 4, {}, { status: "running" }, { status: "running", startedAt: 5, error: "mine" }, { status: "pending", endedAt: 9, error: "" },
    { status: "awaiting_permission" }, { status: "waiting_for_input" }, { status: "waiting_for_input", askerGone: true }, { status: "success" },
    { status: "running", name: "mcp__x__ask_user_question", userResponse: { kind: "questions", answers: { a: 1 } } },
    { status: "running", name: "ask_user_question", userResponse: { kind: "questions", answers: null } },
    { status: "waiting_for_input", name: "mcp__topics__google_call" }, { status: "waiting_for_input", name: "google_call", askerGone: true, endedAt: 3 },
  ];
  for (const alive of [false, true]) {
    const bunTools = structuredClone(tools);
    const touched = bunTools.map((t) => finalizeOrphanTool(t as never, { childAlive: alive, now: 100 }));
    expect(await driver.request({ op: "orphanTool", tools, alive, now: 100 })).toEqual(plain({ tools: bunTools, touched }));
  }
  for (const input of [
    { orphansNow: ["abcdefghij", "k"], orphansBefore: ["abcdefghij"], uiStateRows: 3, enabled: true },
    { orphansNow: ["a"], orphansBefore: [], uiStateRows: 3, enabled: true },
    { orphansNow: [], orphansBefore: [], uiStateRows: 1, enabled: true },
    { orphansNow: ["a"], orphansBefore: ["a"], uiStateRows: 0, enabled: true },
    { orphansNow: ["a"], orphansBefore: ["a"], uiStateRows: 1, enabled: false },
  ]) {
    const plan = planOrphanPark({ ...input, orphansBefore: new Set(input.orphansBefore) });
    expect(await driver.request({ op: "park", ...input })).toEqual(plain({ plan, line: formatOrphanParkPlan(plan) }));
  }
});

test("cache folders and offload rounds", async () => {
  const home = join(root, "home");
  mkdirSync(join(home, "c"), { recursive: true });
  writeFileSync(join(home, "file"), "");
  const values = [join(home, "c"), home, root, "/", "relative", join(home, "missing"), join(home, "file"), `${home}/c/../c`, `${home}/c/..`];
  expect(await driver.request({ op: "cacheDir", values, home })).toEqual(values.map((v) => usableCacheDir(v, home)));
  const rounds = ["app_0123abc", "pw-srv", "app_12", "Repo_ABCDEF12", "live_abcdef"].map((name, i) => ({ name, path: `C:\\off\\${name}`, mtimeMs: i * 1000 }));
  const lines = ["node c:/off/LIVE_abcdef/run.js"];
  for (const afterMin of [1, 1000]) {
    expect(await driver.request({ op: "orphanRounds", rounds, lines, now: 600_000, afterMin })).toEqual(pickOrphans(rounds, lines, 600_000, afterMin));
  }
});

// --- on a database

/** Builds a database, runs Bun on one copy and Rust on another, and compares what is left. */
async function onCopies(name: string, schema: string, op: Record<string, unknown>, bun: (db: Database) => unknown, dump: string[]) {
  const seed = join(root, `${name}.db`);
  rmSync(seed, { force: true });
  const made = new Database(seed);
  made.exec(schema);
  made.close();
  const [a, b] = [join(root, `${name}-bun.db`), join(root, `${name}-rust.db`)];
  copyFileSync(seed, a);
  copyFileSync(seed, b);
  const bunDb = new Database(a);
  const expected = bun(bunDb);
  const rust = await driver.request({ ...op, db: b });
  const rustDb = new Database(b);
  for (const sql of dump) expect(rustDb.query(sql).all()).toEqual(bunDb.query(sql).all());
  expect(rust).toEqual(plain(expected));
  bunDb.close();
  rustDb.close();
}

test("a card born in a node run", async () => {
  const schema = `CREATE TABLE tasks (assigned_topic_id TEXT, claude_task_id TEXT, archived INTEGER);
    INSERT INTO tasks VALUES ('a','node-run:1',0), ('b','node-run:2',1), ('c','other',0), ('d','node-run:3',NULL);`;
  const values = ["a", "b", "c", "d", "e", "", null];
  await onCopies("gate", schema, { op: "nodeRun", values }, (db) => values.map((t) => topicIsNodeRun(db, t)), []);
});

test("the stay-local sweep", async () => {
  const card = (id: string, text: string, extra = "'todo', 1, NULL, 0, 0") => `INSERT INTO tasks (id, text, description, status, stay_local, stay_local_until, node_run_open, archived) VALUES ('${id}', '${text}', '', ${extra});`;
  const note = (task: string, content: string) => `INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES ('${task}-c', '${task}', 'system', '${content}', '1', 'service');`;
  const schema = `CREATE TABLE tasks (id TEXT, text TEXT, description TEXT, status TEXT, stay_local INTEGER, stay_local_until TEXT, node_run_open INTEGER, archived INTEGER, updated_at TEXT);
    CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, created_at TEXT, kind TEXT);
    ${card("plain", "fix the README")} ${card("tray", "the Tray icon")} ${card("path", "edit ~/x")} ${card("dock", "dockerfile")} ${card("menu", "Menubar")}
    ${card("person", "nothing")} ${card("done", "nothing")} ${card("disp", "nothing")} ${card("working", "nothing", "'in_progress', 1, NULL, 0, 0")} ${card("dated", "nothing", "'todo', 1, 'x', 0, 0")}
    ${note("person", "«Solo Mac», senza scadenza: ok")} ${note("done", "Pin «solo Mac» tolto: già")} ${note("disp", "usa file che stanno solo su questo Mac")}`;
  await onCopies("stay", schema, { op: "stayLocal" }, (db) => runStayLocalSweep(db as never), [
    "SELECT id, stay_local FROM tasks ORDER BY id",
    "SELECT task_id, author, content, kind FROM task_comments ORDER BY task_id, content",
  ]);
});

test("silent nodes leave the choices and come back", async () => {
  const now = 1_700_000_000_000;
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const schema = `CREATE TABLE machines (id TEXT, name TEXT);
    CREATE TABLE topics_check_paused_pins (kind TEXT, ref_id TEXT, machine_id TEXT, paused_at TEXT, PRIMARY KEY (kind, ref_id));
    CREATE TABLE board_settings (project_id TEXT, dispatch_machine_id TEXT, dispatch_stay_local INTEGER);
    CREATE TABLE tasks (id TEXT, status TEXT, machine_id TEXT, stay_local INTEGER, archived INTEGER, node_run_open INTEGER, delegated_start_capability_id TEXT, claude_task_id TEXT, overflowed_at TEXT);
    CREATE TABLE task_comments (id TEXT, task_id TEXT, author TEXT, content TEXT, created_at TEXT, kind TEXT);
    INSERT INTO machines VALUES ('dead','PC'), ('back','Mini');
    INSERT INTO board_settings VALUES ('p1','dead',0), ('p2','dead',1), ('p3',NULL,0), ('p4','other',0);
    INSERT INTO topics_check_paused_pins VALUES ('board','p3','back','${ago(5)}'), ('board','p4','back','${ago(1)}'), ('card','c-back','back','${ago(2)}'), ('card','c-gone','back','${ago(2)}'), ('card','c-still','dead','${ago(2)}'), ('board','p9','zz','${ago(0.2)}');
    INSERT INTO tasks (id, status, machine_id, stay_local, archived, claude_task_id, overflowed_at) VALUES ('c-back','todo',NULL,0,0,NULL,NULL), ('c-gone','done',NULL,0,0,NULL,NULL), ('mine','todo','dead',0,0,NULL,NULL), ('sys','todo','dead',0,0,NULL,'x'), ('mirror','todo','dead',0,0,'node-run:1',NULL), ('local','todo','dead',1,0,NULL,NULL);`;
  const machines = [
    { id: "dead", name: "PC", online: false, heartbeatAt: now - 30 * 3_600_000 },
    { id: "back", name: "Mini", online: true, heartbeatAt: now },
    { id: "never", name: "N", online: false, heartbeatAt: 0 },
  ];
  const bun = (db: Database) => {
    const svc = {
      get: () => null,
      update: ({ taskId, patch }: any) => db.query("UPDATE tasks SET machine_id = ? WHERE id = ?").run(patch.machineId, taskId),
      addComment: ({ taskId, content }: any) => db.query("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (hex(randomblob(8)), ?, 'system', ?, '', 'service')").run(taskId, content),
    };
    const cure = createSilentNodeCure({ db, svc: svc as never, emit: () => {}, now: () => now });
    const reports = cure.run({ machines } as never, { silentNodeHours: 2 } as never);
    return { reports, notes: pausedBoardNotes(db, now) };
  };
  await onCopies("silent", schema, { op: "silent", machines, hours: 2, now }, bun, [
    "SELECT * FROM topics_check_paused_pins ORDER BY kind, ref_id",
    "SELECT * FROM board_settings ORDER BY project_id",
    "SELECT id, machine_id FROM tasks ORDER BY id",
    "SELECT task_id, content FROM task_comments ORDER BY task_id, content",
  ]);
});

test("ui_state loses the references it should, and nothing else", async () => {
  const t = (n: number) => `${String(n).repeat(8)}-1111-1111-1111-111111111111`;
  const [inProject, loose, archived] = [t(1), t(2), t(3)];
  const store = { panes: { [inProject]: { id: inProject }, [`browser:${archived}`]: { x: 1 }, [loose]: { id: loose } }, groups: { g: { paneIds: [inProject, `browser:${archived}`, loose] }, h: null }, activePaneId: inProject, focusedTopicId: loose, closedStack: [{ id: inProject }, { id: loose }, inProject, 2, 1.5e21], nested: { x: { id: inProject }, activeTopicId: inProject, "2": true, "1": "é\u2028" }, nonChatPanes: [{ id: `browser:${archived}` }, { id: `browser:${loose}` }, null] };
  const rows: [string, string][] = [
    ["pane-store-v2", JSON.stringify(store)],
    ["topics-project-panes-abc", JSON.stringify(store)],
    ["topics-project-layout-abc", JSON.stringify({ activePaneId: inProject })],
    ["clean", `{"a":1}`], ["scalar", `"${inProject}"`], ["broken", "{"], ["list", JSON.stringify([inProject, loose])],
  ];
  const schema = `CREATE TABLE topics (id TEXT, project_path TEXT, archived INTEGER);
    CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER DEFAULT 1, server_seq INTEGER, updated_at TEXT);
    INSERT INTO topics VALUES ('${inProject}','/p',0), ('${loose}','',0), ('${archived}','/p',1);
    ${rows.map(([k, v], i) => `INSERT INTO ui_state (key, value, server_seq) VALUES ('${k}', '${v.replaceAll("'", "''")}', ${i});`).join("\n")}`;
  for (const payload of [store, [1], "x", null]) {
    await onCopies("ui", schema, { op: "uiState", payload }, (db) => {
      const orphans = purgeOrphanTopicRefs(db);
      const panes = purgeArchivedBrowserPanes(db);
      return { orphans, panes, filtered: dropArchivedBrowserPanesInDb(db, structuredClone(payload)) };
    }, ["SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key"]);
  }
});

test("the boot closes what a dead turn left running", async () => {
  const running = { id: "t1", status: "running", startedAt: 5 };
  const permission = { id: "t2", status: "awaiting_permission" };
  const asked = { id: "t3", status: "running", name: "ask_user_question", userResponse: { kind: "questions", answers: { q: "a" }, submittedAt: "2026-01-01T00:00:00.000Z" }, questions: [{ question: "q" }] };
  const column = (calls: unknown[]) => JSON.stringify(calls).replaceAll("'", "''");
  const blocks = (calls: unknown[]) => column([{ kind: "text", text: "Interrotto" }, ...calls.map((toolCall) => ({ kind: "tool", toolCall }))]);
  const row = (id: string, session: string, content: string | null, calls: unknown[], extra: { partial?: number; end?: string; old?: boolean } = {}) =>
    `INSERT INTO messages (id, session_key, role, content, tool_calls, blocks, partial, end_reason, timestamp) VALUES ('${id}', '${session}', 'assistant', ${content === null ? "NULL" : `'${content}'`}, '${column(calls)}', '${blocks(calls)}', ${extra.partial ?? 0}, ${extra.end ? `'${extra.end}'` : "NULL"}, ${extra.old ? "'2000-01-01'" : "datetime('now')"});`;
  const schema = `CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, tool_calls BLOB, blocks BLOB, partial INTEGER DEFAULT 0, end_reason TEXT, timestamp TEXT);
    CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
    CREATE TABLE retirements (kind TEXT, ref_id TEXT, retired_at TEXT);
    CREATE TABLE owed_answers (session_key TEXT, tool_call_id TEXT, row_id TEXT, created_at INTEGER, PRIMARY KEY (session_key, tool_call_id));
    INSERT INTO topics VALUES ('x','gone',1);
    ${row("mute", "s1", null, [running])} ${row("prose", "s1", "said", [running])} ${row("live", "s2", null, [running, permission])}
    ${row("cut", "s1", "", [running], { end: "cut-by-restart" })} ${row("answer", "s3", null, [asked])} ${row("fork", "s3", null, [asked])}
    ${row("done", "s1", null, [{ id: "d", status: "error", error: "Interrotto: x" }])} ${row("busy", "s1", null, [running], { partial: 1 })}
    ${row("archived", "gone", null, [running])} ${row("old", "s1", null, [running], { old: true })}`;
  const realNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    await onCopies("orphans", schema, { op: "orphanRows", live: ["s2"], now: 1_800_000_000_000 },
      (db) => {
        const owed = finalizeOrphanedRunningTools(db, new Set(["s2"])).map((o) => [o.sessionKey, o.toolCallId]);
        // The third pass (`bonificaTurniMuti`) is the chat slice's: the port is asked, the fake writes nothing.
        // Bun compresses long columns (`encodeCol`); the port hands plain text to their owner.
        for (const r of db.query("SELECT id, tool_calls, blocks FROM messages").all() as { id: string; tool_calls: unknown; blocks: unknown }[]) {
          const kept = (JSON.parse(decodeCol(r.blocks)!) as { kind: string }[]).filter((x) => x.kind !== "error");
          db.run("UPDATE messages SET tool_calls = ?, blocks = ? WHERE id = ?", [decodeCol(r.tool_calls)!, JSON.stringify(kept), r.id]);
        }
        return owed;
      },
      ["SELECT id, content, tool_calls, blocks FROM messages ORDER BY id", "SELECT session_key, tool_call_id, row_id, created_at FROM owed_answers ORDER BY session_key"]);
  } finally {
    Date.now = realNow;
  }
});
