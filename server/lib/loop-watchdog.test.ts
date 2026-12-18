/**
 * @covers LOOPLAG-02
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_WATCHDOG_CONFIG, watchdogTick, type WatchdogDeps, type WatchdogState } from "./loop-watchdog";

const MIN = 60_000;

function harness(answers: (method: string) => number | null) {
  let t = 1_000_000_000;
  let st: WatchdogState = {};
  const log: string[] = [];
  const calls: string[] = [];
  const deps: WatchdogDeps = {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    request: async (method, path) => {
      calls.push(`${method} ${path}`);
      const status = answers(method);
      return { status, info: status === null ? "timeout" : "1 ms" };
    },
    serverPid: () => 42,
    pidAlive: () => true,
    kill9: (pid) => calls.push(`kill9 ${pid}`),
    takeSample: async () => "/tmp/sample.txt",
    forceRestart: async () => {
      calls.push("force");
      return 0;
    },
    alert: async (s) => {
      calls.push(`alert ${s}`);
    },
    loadState: () => ({ ...st }),
    saveState: (s) => {
      st = { ...s };
    },
    log: (l) => log.push(l),
  };
  return { deps, calls, log, advance: (ms: number) => (t += ms), state: () => st };
}

async function ticks(h: ReturnType<typeof harness>, n: number) {
  for (let i = 0; i < n; i++) {
    await watchdogTick(DEFAULT_WATCHDOG_CONFIG, h.deps);
    h.advance(MIN);
  }
}

const posts = (calls: string[]) => calls.filter((c) => c.startsWith("POST"));

describe("loop watchdog", () => {
  test("a server that answers, even with a 401, is alive and nothing happens", async () => {
    const h = harness(() => 401);
    expect(await watchdogTick(DEFAULT_WATCHDOG_CONFIG, h.deps)).toBe(0);
    expect(h.calls).toEqual(["GET /__daemon/healthz"]);
  });

  test("mute under five minutes: only counted, no restart", async () => {
    const h = harness(() => null);
    await ticks(h, 3);
    expect(posts(h.calls)).toEqual([]);
  });

  test("mute for five minutes: sample once, clean restart, alert when back", async () => {
    let mute = true;
    const h = harness((method) => (method === "POST" ? 202 : mute ? null : 200));
    await ticks(h, 6);
    expect(posts(h.calls)).toEqual(["POST /__daemon/restart-when-idle"]);
    expect(h.calls).not.toContain("force");
    expect(h.state().sample).toBe("/tmp/sample.txt");
    mute = false;
    await ticks(h, 1);
    expect(h.calls).toContain("alert /tmp/sample.txt");
  });

  test("clean restart unanswered: forced restart, then SIGKILL when still mute", async () => {
    const h = harness(() => null);
    await ticks(h, 6);
    expect(h.calls).toContain("force");
    expect(h.calls).toContain("kill9 42");
  });

  test("cooldown: a second attempt within 30 minutes does not restart again", async () => {
    const h = harness(() => null);
    await ticks(h, 6);
    const before = posts(h.calls).length;
    await ticks(h, 3);
    expect(posts(h.calls).length).toBe(before);
  });

  test("a gap above three minutes resets the count (a sleeping Mac is not a mute server)", async () => {
    const h = harness(() => null);
    await ticks(h, 1);
    h.advance(30 * MIN);
    await ticks(h, 1);
    expect(posts(h.calls)).toEqual([]);
    expect(h.log.some((l) => l.includes("count reset"))).toBe(true);
  });

  test("dry run: exit 1 on a mute server and no state written", async () => {
    const h = harness(() => null);
    expect(await watchdogTick(DEFAULT_WATCHDOG_CONFIG, h.deps, true)).toBe(1);
    expect(h.state()).toEqual({});
  });
});
