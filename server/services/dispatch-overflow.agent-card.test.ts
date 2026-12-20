/**
 * @covers SCHED-14
 */
// A card born from a registry agent's job runs in that agent's workspace on this machine:
// a node or the cloud would run it in a board worktree, so it never leaves.
import { describe, expect, it } from "bun:test";
import { overflowEligible } from "./dispatch-overflow";

const base = { machineId: null, text: "Daily report" };

describe("SCHED-14 a card that names a registry agent", () => {
  it("is not eligible for the overflow", () => {
    expect(overflowEligible({ ...base, agentId: "reporter" }, { dispatchOverflow: true }, "mac")).toBe(false);
  });
  it("stays ineligible even when it declares its requirements", () => {
    expect(overflowEligible({ ...base, agentId: "reporter", requires: [] }, { dispatchOverflow: true }, "mac")).toBe(false);
  });
  it("the same card without an agent is still eligible", () => {
    expect(overflowEligible({ ...base, agentId: null }, { dispatchOverflow: true }, "mac")).toBe(true);
  });
});
