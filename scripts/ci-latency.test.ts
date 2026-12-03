/**
 * @covers GATE-26
 */
import { describe, expect, it } from "bun:test";
import { percentile, verdictMinutes } from "./ci-latency.ts";

const run = { id: 1, created_at: "2026-11-30T10:00:00Z", conclusion: "success", run_attempt: 1, head_branch: "topics/example" };

describe("ci-latency", () => {
  it("ends at the last job that decides, ignoring cleanup and skipped jobs", () => {
    const jobs = [
      { name: "unit", conclusion: "success", completed_at: "2026-11-30T10:10:00Z" },
      { name: "give back the permanent node's runners / delete", conclusion: "success", completed_at: "2026-11-30T10:40:00Z" },
      { name: "tauri", conclusion: "skipped", completed_at: "2026-11-30T10:50:00Z" },
    ];
    expect(verdictMinutes(run, jobs)).toBe(10);
  });

  it("takes the nearest-rank percentile", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
  });
});
