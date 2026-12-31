/**
 * The server's GitHub calls leave through one paced queue, and bulk ones can
 * leave from a configured remote machine instead of this one.
 *
 * @covers KANBAN-145
 *
 * 18/12/2026: 28 `gh run cancel` fired back to back from the Mac got the pair
 * Mac -> api.github.com blocked by the home router's IDS for an hour.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubPort, spawnCapped } from "./ci-evidence";
import {
  GITHUB_QUEUE_FULL_CODE, bulkScript, createRateGate, githubGateConfig, isGithubCall, parseBulkOutput, parsePrefix, resetGithubGate, runGithubBulk,
  type RateGateClock,
} from "../../scripts/lib/git/github-gate";

/** A clock whose timers fire only when the test advances it. */
function manualClock() {
  let t = 0;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const clock: RateGateClock = { now: () => t, later: (fn, ms) => { timers.push({ at: t + ms, fn }); } };
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      t = next.at;
      next.fn();
      await Promise.resolve();
    }
    t = end;
    await Promise.resolve();
  };
  return { clock, advance, now: () => t };
}

/** No window of time holds more calls than the bucket allows: burst + rate x window (+ slack for process start jitter). */
function maxExcess(times: number[], rate: number, burst: number): number {
  const s = [...times].sort((a, b) => a - b);
  let worst = -Infinity;
  for (let i = 0; i < s.length; i++) {
    for (let j = i; j < s.length; j++) {
      const allowed = burst + (rate * (s[j]! - s[i]!)) / 1000;
      worst = Math.max(worst, j - i + 1 - allowed);
    }
  }
  return worst;
}

describe("createRateGate", () => {
  test("50 calls asked at once leave at most `burst` at once, then one per 1/rate, all of them, in order", async () => {
    const m = manualClock();
    const gate = createRateGate({ rate: 2, burst: 3, clock: m.clock });
    const left: Array<{ i: number; t: number }> = [];
    const all = Array.from({ length: 50 }, (_, i) => gate.acquire().then(() => { left.push({ i, t: m.now() }); }));
    await Promise.resolve();
    expect(left.length).toBe(3);
    await m.advance(499);
    expect(left.length).toBe(3);
    await m.advance(1);
    expect(left.length).toBe(4);
    await m.advance(60_000);
    await Promise.all(all);
    expect(left.length).toBe(50);
    expect(left.map((l) => l.i)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(maxExcess(left.map((l) => l.t), 2, 3)).toBeLessThanOrEqual(0);
    // 3 at t=0, the other 47 at 500 ms each: the last one at 23.5 s.
    expect(left.at(-1)!.t).toBe(23_500);
  });

  test("an idle gate refills up to burst and no further", async () => {
    const m = manualClock();
    const gate = createRateGate({ rate: 1, burst: 2, clock: m.clock });
    await m.advance(3_600_000);
    let n = 0;
    for (let i = 0; i < 5; i++) void gate.acquire().then(() => { n++; });
    await Promise.resolve(); await Promise.resolve();
    expect(n).toBe(2);
    expect(gate.queued()).toBe(3);
  });
});

describe("lanes and ceiling", () => {
  test("a land call asked after 20 cancellations leaves before them", async () => {
    const m = manualClock();
    const gate = createRateGate({ rate: 1, burst: 1, clock: m.clock });
    await gate.acquire();
    const order: string[] = [];
    const bulk = Array.from({ length: 20 }, (_, i) => gate.acquire("bulk").then(() => order.push(`c${i}`)));
    const land = gate.acquire("high").then(() => order.push("land"));
    await m.advance(30_000);
    await Promise.all([...bulk, land]);
    expect(order[0]).toBe("land");
    expect(order.length).toBe(21);
  });

  test("the queue has a ceiling: beyond it a call fails instead of waiting forever", async () => {
    const m = manualClock();
    const gate = createRateGate({ rate: 1, burst: 1, maxQueue: 3, clock: m.clock });
    await gate.acquire();
    const waiting = [1, 2, 3].map(() => gate.acquire().catch(() => "x"));
    // A short real timeout: without the ceiling the call would wait forever and the test would hang instead of failing.
    const verdict = await Promise.race([
      gate.acquire().then(() => "waited", (e: Error) => e.message),
      new Promise<string>((r) => setTimeout(() => r("hung"), 1000)),
    ]);
    expect(verdict).toMatch(/queue full/);
    expect(gate.queued()).toBe(3);
    void waiting;
  });
});

describe("configuration", () => {
  test("prudent defaults, no host assumed", () => {
    expect(githubGateConfig({})).toEqual({ rate: 1, burst: 3, maxQueue: 500, bulkRemote: null, bulkMin: 5 });
  });
  test("values from the environment; nonsense falls back to the default", () => {
    expect(githubGateConfig({ TOPICS_GITHUB_RATE: "0.5", TOPICS_GITHUB_BURST: "2", TOPICS_GITHUB_BULK_REMOTE: "ssh my-node", TOPICS_GITHUB_BULK_MIN: "10" }))
      .toEqual({ rate: 0.5, burst: 2, maxQueue: 500, bulkRemote: ["ssh", "my-node"], bulkMin: 10 });
    expect(githubGateConfig({ TOPICS_GITHUB_RATE: "-1", TOPICS_GITHUB_BURST: "x" })).toMatchObject({ rate: 1, burst: 3 });
    expect(parsePrefix('["ssh","-o","BatchMode=yes","node a"]')).toEqual(["ssh", "-o", "BatchMode=yes", "node a"]);
    expect(parsePrefix("[1]")).toBeNull();
    expect(parsePrefix("  ")).toBeNull();
  });
});

describe("isGithubCall", () => {
  test("every gh, and only the git subcommands that reach the remote", () => {
    expect(isGithubCall(["gh", "run", "cancel", "1"])).toBe(true);
    expect(isGithubCall(["/opt/homebrew/bin/gh", "api", "x"])).toBe(true);
    expect(isGithubCall(["git", "push", "origin", "x"])).toBe(true);
    expect(isGithubCall(["git", "-C", "/tmp/clone", "fetch", "origin"])).toBe(true);
    expect(isGithubCall(["git", "ls-remote", "origin"])).toBe(true);
    expect(isGithubCall(["git", "rev-list", "--count", "a..b"])).toBe(false);
    expect(isGithubCall(["git", "-C", "/tmp/push", "status"])).toBe(false);
    expect(isGithubCall(["ssh", "node", "gh"])).toBe(false);
  });
});

describe("bulk script", () => {
  test("each argument survives the quoting, each call reports its exit code", () => {
    const script = bulkScript([["gh", "run", "cancel", "1"], ["echo", "it's"]], 4);
    expect(script).toContain(`'gh' 'run' 'cancel' '1'`);
    expect(script).toContain(`'echo' 'it'\\''s'`);
    expect(script).toContain("sleep 0.250");
    expect(parseBulkOutput("noise\n__topics_github_bulk__ 1 0\n__topics_github_bulk__ 0 1\n", 3)).toEqual([1, 0, null]);
  });

  test("a call the remote did not report on runs locally afterwards", async () => {
    const seen: string[][] = [];
    const local = async (argv: string[]) => { seen.push(argv); return { code: 0, out: "", err: "" }; };
    const remote = async (argv: string[]) => { seen.push(argv); return { code: 255, out: "__topics_github_bulk__ 0 0\n", err: "connection closed" }; };
    const calls = [["gh", "run", "cancel", "1"], ["gh", "run", "cancel", "2"]];
    const r = await runGithubBulk(calls, "/", local, { rate: 1, burst: 3, bulkRemote: ["remote"], bulkMin: 2, maxQueue: 500 }, remote);
    expect(r.via).toBe("remote");
    expect(r.results.map((x) => x.code)).toEqual([0, 0]);
    expect(seen.map((a) => a[0])).toEqual(["remote", "gh"]);
    expect(seen[1]).toEqual(calls[1]!);
  });
});

/**
 * THE SERVER'S REAL DOOR, with a fake `gh` on PATH that logs when it started:
 * this is the test that goes red when the queue is taken out of spawnCapped.
 */
describe("spawnCapped and the GitHub queue", () => {
  const ENV_KEYS = ["PATH", "GH_LOG", "TOPICS_GITHUB_RATE", "TOPICS_GITHUB_BURST", "TOPICS_GITHUB_QUEUE_MAX", "TOPICS_GITHUB_BULK_REMOTE", "TOPICS_GITHUB_BULK_MIN", "REMOTE_LOG"] as const;
  let saved: Record<string, string | undefined> = {};
  let dir = "";
  let log = "";
  let remoteLog = "";

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    dir = mkdtempSync(join(tmpdir(), "github-gate-"));
    log = join(dir, "gh.log");
    remoteLog = join(dir, "remote.log");
    const gh = join(dir, "gh");
    writeFileSync(gh, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.GH_LOG, JSON.stringify({ t: Date.now(), remote: process.env.FAKE_REMOTE_SIDE ?? null, args: process.argv.slice(2) }) + "\\n");
`);
    chmodSync(gh, 0o755);
    // The "remote machine": a wrapper that marks the side it runs on and executes the rest of the argv.
    const remote = join(dir, "fake-remote");
    writeFileSync(remote, `#!/bin/sh\necho "$*" >> "$REMOTE_LOG"\nFAKE_REMOTE_SIDE=node exec "$@"\n`);
    chmodSync(remote, 0o755);
    process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
    process.env.GH_LOG = log;
    process.env.REMOTE_LOG = remoteLog;
    delete process.env.TOPICS_GITHUB_BULK_REMOTE;
    delete process.env.TOPICS_GITHUB_BULK_MIN;
    resetGithubGate();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetGithubGate();
    rmSync(dir, { recursive: true, force: true });
  });

  const entries = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as { t: number; remote: string | null; args: string[] });

  test("50 GitHub calls asked together leave at the configured pace, and all of them arrive", async () => {
    const rate = 20, burst = 3;
    process.env.TOPICS_GITHUB_RATE = String(rate);
    process.env.TOPICS_GITHUB_BURST = String(burst);
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      spawnCapped(["gh", "api", `repos/o/r/actions/runs/${i}`], dir)));
    const took = Date.now() - started;
    expect(results.every((r) => r.code === 0)).toBe(true);
    const got = entries();
    expect(got.length).toBe(50);
    expect(new Set(got.map((e) => e.args[1])).size).toBe(50);
    // 47 calls after the burst at 50 ms each: no less than ~2.35 s in all.
    expect(took).toBeGreaterThanOrEqual(((50 - burst) / rate) * 1000 - 50);
    // Never more calls in any window than the bucket allows (10 tokens of slack, unqueued gives ~47 for process start jitter).
    expect(maxExcess(got.map((e) => e.t), rate, burst)).toBeLessThanOrEqual(10);
  }, 30_000);

  test("with a remote configured, a bulk cancellation leaves from the remote command, not from this machine", async () => {
    process.env.TOPICS_GITHUB_RATE = "50";
    process.env.TOPICS_GITHUB_BULK_REMOTE = JSON.stringify([join(dir, "fake-remote")]);
    process.env.TOPICS_GITHUB_BULK_MIN = "5";
    const ids = Array.from({ length: 28 }, (_, i) => 1000 + i);
    const out = await githubPort().cancelRuns!("o/r", ids);
    expect(out.every((r) => r.ok)).toBe(true);
    expect(out.length).toBe(28);
    // One invocation of the remote command for the whole batch...
    expect(readFileSync(remoteLog, "utf8").trim().split("\n")).toEqual(["sh -s"]);
    // ...and every cancellation ran on the remote side, none from here.
    const got = entries();
    expect(got.length).toBe(28);
    expect(got.every((e) => e.remote === "node")).toBe(true);
    expect(got.map((e) => e.args.slice(0, 3).join(" "))).toEqual(ids.map((id) => `run cancel ${id}`));
  }, 30_000);

  test("a full queue answers like a failed call: the overflow resolves with a code and a message, the queued calls arrive", async () => {
    process.env.TOPICS_GITHUB_RATE = "20";
    process.env.TOPICS_GITHUB_BURST = "1";
    process.env.TOPICS_GITHUB_QUEUE_MAX = "2";
    resetGithubGate();
    // 1 leaves at once, 2 wait in the queue, the 4th finds it full.
    const calls = Array.from({ length: 4 }, (_, i) => spawnCapped(["gh", "run", "view", String(i)], tmpdir(), 10_000));
    const results = await Promise.race([
      Promise.all(calls),
      new Promise<null>((r) => setTimeout(() => r(null), 5000)),
    ]);
    expect(results).not.toBeNull();
    const rs = results!;
    expect(rs.filter((r) => r.code === 0).length).toBe(3);
    const refused = rs.filter((r) => r.code !== 0);
    expect(refused.length).toBe(1);
    expect(refused[0]!.code).toBe(GITHUB_QUEUE_FULL_CODE);
    expect(refused[0]!.err).toMatch(/queue full/);
    expect(entries().length).toBe(3);
  }, 15_000);

  test("without a remote, the same bulk cancellation runs here, paced by the queue", async () => {
    process.env.TOPICS_GITHUB_RATE = "10";
    process.env.TOPICS_GITHUB_BURST = "2";
    const out = await githubPort().cancelRuns!("o/r", [1, 2, 3, 4, 5, 6]);
    expect(out.every((r) => r.ok)).toBe(true);
    expect(existsSync(remoteLog)).toBe(false);
    const got = entries();
    expect(got.length).toBe(6);
    expect(got.every((e) => e.remote === null)).toBe(true);
    expect(maxExcess(got.map((e) => e.t), 10, 2)).toBeLessThanOrEqual(10);
  }, 30_000);
});

describe("every server door to GitHub goes through the queue", () => {
  test("runGit waits its turn for network git and not for local git", async () => {
    const { runGit } = await import("../../scripts/lib/git/run-git");
    resetGithubGate();
    process.env.TOPICS_GITHUB_RATE = "5";
    process.env.TOPICS_GITHUB_BURST = "1";
    resetGithubGate();
    const dir = process.cwd();
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 4 }, () => runGit(dir, ["ls-remote", "--exit-code", "/nonexistent-remote-for-test"], { timeoutMs: 5000 })));
    // 4 calls at 5/s with burst 1: the last one leaves at >= 3 * 200 ms.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
    const t1 = Date.now();
    await Promise.all(Array.from({ length: 4 }, () => runGit(dir, ["rev-parse", "HEAD"], { timeoutMs: 5000 })));
    expect(Date.now() - t1).toBeLessThan(500);
  });
});
