/** @covers MACHINE-41 */
import { describe, expect, test } from "bun:test";
import { checkQueueSnapshot, localCheckThresholdGB, placeCheck } from "./heavy-check-queue";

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
