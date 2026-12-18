/** @covers MACHINE-45 */
import { describe, expect, test } from "bun:test";
import { checkQueueSnapshot, checkRoute, localCheckThresholdGB, placeCheck } from "./heavy-check-queue";

describe("heavy check placement", () => {
  test("threshold is the median of the measured peaks", () => {
    expect(localCheckThresholdGB([])).toBeNull();
    expect(localCheckThresholdGB([3, 1, 2])).toBe(2);
    expect(localCheckThresholdGB([1, 2, 3, 4])).toBe(2.5);
  });
  test("a heavy card goes remote, a light one stays local, unmeasured goes remote when a remote exists", () => {
    expect(placeCheck({ cardPeakGB: 1.5, thresholdGB: 0.5, remoteAvailable: true })).toBe("remote");
    expect(placeCheck({ cardPeakGB: 0.3, thresholdGB: 0.5, remoteAvailable: true })).toBe("local");
    expect(placeCheck({ cardPeakGB: null, thresholdGB: 0.5, remoteAvailable: true })).toBe("remote");
    expect(placeCheck({ cardPeakGB: 9, thresholdGB: 0.5, remoteAvailable: false })).toBe("local");
  });
  test("queue weight counts waiting checks and their card peaks", () => {
    const runs = [
      { id: "a", pid: 1, name: "unit", taskId: "t1", startedAt: 0, queued: true },
      { id: "b", pid: 2, name: "lint", taskId: "t2", startedAt: 0 },
      { id: "c", pid: 3, name: "e2e", startedAt: 0, queued: true },
    ];
    expect(checkQueueSnapshot((id) => (id === "t1" ? 1.5 : null), runs)).toEqual({ waiting: 2, running: 1, waitingMemMB: 1500 });
  });
});

describe("check route", () => {
  const which = (b: string) => (b === "offload" ? "/bin/offload" : null);
  const peaks = [0.5, 1, 2];
  test("a light command never moves", () => {
    expect(checkRoute("bun run typecheck", { cardPeakGB: 9, peaksGB: peaks, env: {}, which })).toEqual({ place: "local", env: {} });
  });
  test("a heavy card goes remote and keeps the scripts offloading", () => {
    expect(checkRoute("bun run test:unit", { cardPeakGB: 3, peaksGB: peaks, env: {}, which })).toEqual({ place: "remote", env: {} });
  });
  test("a light heavy check stays here and tells the scripts not to send it away", () => {
    expect(checkRoute("bun run test:touched", { cardPeakGB: 0.4, peaksGB: peaks, env: {}, which }).env).toEqual({ TOPICS_TEST_LOCAL: "1" });
    // a build has no remote road: it stays local and keeps the memory wait
    expect(checkRoute("bun run build", { cardPeakGB: 9, peaksGB: peaks, env: {}, which })).toEqual({ place: "local", env: {} });
  });
  test("with no remote everything is local", () => {
    expect(checkRoute("bun run test:unit", { cardPeakGB: 3, peaksGB: peaks, env: {}, which: () => null }).place).toBe("local");
    expect(checkRoute("bun run test:unit", { cardPeakGB: 3, peaksGB: peaks, env: { CI: "1" }, which }).place).toBe("local");
  });
});
