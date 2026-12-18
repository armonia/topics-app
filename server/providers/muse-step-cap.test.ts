/**
 * Per-step cap: a silent step ends the turn with an error naming it.
 * @covers MUSE-02
 */
import { describe, expect, it } from "bun:test";
import { buildSafeEnv, findStalledStep, MUSE_STEP_TIMEOUT_MS } from "./muse";

describe("muse per-step cap", () => {
  it("names the open step silent past the cap", () => {
    const now = 1_000_000;
    const tasks = [
      { name: "read", started: true, closed: true, startedAt: now - 10 * MUSE_STEP_TIMEOUT_MS },
      { name: "bash", started: true, closed: false, startedAt: now - MUSE_STEP_TIMEOUT_MS - 1 },
    ];
    expect(findStalledStep(tasks, now, MUSE_STEP_TIMEOUT_MS)).toBe("bash");
  });

  it("ignores steps still within the cap", () => {
    const now = 1_000_000;
    expect(findStalledStep([{ name: "bash", started: true, closed: false, startedAt: now - 1000 }], now, MUSE_STEP_TIMEOUT_MS)).toBeNull();
  });
});

describe("muse harness env", () => {
  it("puts ~/bin on PATH", () => {
    const home = process.env.HOME;
    process.env.HOME = "/home/someone";
    try {
      expect(buildSafeEnv().PATH?.split(":")).toContain("/home/someone/bin");
    } finally {
      process.env.HOME = home;
    }
  });
});
