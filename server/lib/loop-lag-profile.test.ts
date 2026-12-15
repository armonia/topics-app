/**
 * @covers LOOPLAG-03
 *
 * The profile is worth a line only if it names the function that held the
 * loop: the real-profiler case stalls the loop inside a named function and
 * expects to read that name back.
 */
import { describe, expect, it } from "bun:test";
import { stallProfileLine, startStallProfiler } from "./loop-lag-profile";
import { PROFILE_LINES_PER_HOUR, startLoopLagSampler } from "./loop-lag-sampler";

const f = (name: string, line = 1) => ({ name, sourceURL: "/repo/server/x.ts", line });

describe("stallProfileLine", () => {
  it("ranks self and inclusive shares", () => {
    const line = stallProfileLine([
      { frames: [f("leaf"), f("phase"), f("tick")] },
      { frames: [f("leaf"), f("phase"), f("tick")] },
      { frames: [f("other"), f("tick")] },
      { frames: [] },
    ], { root: "/repo" })!;
    expect(line).toStartWith("[LAG-PROFILE] samples=3 self: leaf@server/x.ts:1 67%, other@server/x.ts:1 33%");
    expect(line).toContain("under: tick@server/x.ts:1 100%, leaf@server/x.ts:1 67%");
  });

  it("is silent without samples", () => {
    expect(stallProfileLine([])).toBeNull();
  });

  it("is off by default and with TOPICS_LAG_PROFILE=0", () => {
    expect(startStallProfiler({})).toBeNull();
    expect(startStallProfiler({ TOPICS_LAG_PROFILE: "0" })).toBeNull();
  });
});

describe("the sampler with the real profiler", () => {
  it("names the function a stall ran in, and prints nothing on schedule", async () => {
    const lines: string[] = [];
    const profile = startStallProfiler({ TOPICS_LAG_PROFILE: "1" })!;
    expect(profile).not.toBeNull();
    const timer = startLoopLagSampler({ log: (l) => lines.push(l), tickMs: 20, thresholdMs: 150, profile });
    await Bun.sleep(80);
    expect(lines).toEqual([]);
    function heavyPhase(): number { let s = 0; const end = performance.now() + 400; while (performance.now() < end) s += Math.sqrt(s + 1); return s; }
    heavyPhase();
    await Bun.sleep(60);
    clearInterval(timer);
    const where = lines.find((l) => l.includes("[LAG-PROFILE]"));
    expect(lines.some((l) => l.includes("[LAG] loop stopped"))).toBe(true);
    expect(where).toContain("heavyPhase@");
  });
});

describe("the profile line cap", () => {
  it("prints at most PROFILE_LINES_PER_HOUR profile lines an hour", () => {
    let clock = 0; let tick: () => void = () => {};
    const orig = globalThis.setInterval;
    (globalThis as { setInterval: unknown }).setInterval = (fn: () => void) => { tick = fn; return { unref() {} }; };
    const lines: string[] = [];
    try {
      startLoopLagSampler({ log: (l) => lines.push(l), tickMs: 10, thresholdMs: 100, now: () => clock, sample: () => ({ footprintMB: null, compressedMB: null, residentMB: null, diskFaults: null }), load1: () => 0, cpuMs: () => 0, profile: () => [{ frames: [f("x")] }] });
      for (let i = 0; i < PROFILE_LINES_PER_HOUR + 20; i++) { clock += 1000; tick(); }
      expect(lines.filter((l) => l.includes("[LAG-PROFILE]")).length).toBe(PROFILE_LINES_PER_HOUR);
      clock += 3_600_000; tick();
      expect(lines.filter((l) => l.includes("[LAG-PROFILE]")).length).toBe(PROFILE_LINES_PER_HOUR + 1);
    } finally { globalThis.setInterval = orig; }
  });
});
