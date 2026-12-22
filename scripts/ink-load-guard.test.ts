/**
 * @covers IDLE-05
 */
import { describe, expect, it } from "bun:test";
import { runnerTooLoaded } from "./ink-load-guard";

describe("ink load guard", () => {
  it("abstains on the load that turned a queue group red (38 on 16 cores)", () => {
    expect(runnerTooLoaded(37.95, 16)).toBe(true);
  });
  it("judges a quiet runner", () => {
    expect(runnerTooLoaded(2, 16)).toBe(false);
    expect(runnerTooLoaded(16, 16)).toBe(false);
  });
});
