/**
 * @covers E2E-GATE-01
 * The e2e server does not read the real RAM for the dispatch floor; every other server does.
 */
import { describe, expect, test } from "bun:test";
import { createDispatchResourceBlockFromInputs, pinMemoryForE2E } from "./dispatch-memory-inputs";

const starved = () => ({ measurable: true, latestGB: 0.5, heldGB: 0.5, coveredMs: 120_000 });
const inputs = { heldMemory: starved, isCliRuntime: () => true };
const floor = (i: typeof inputs) =>
  createDispatchResourceBlockFromInputs({ worktreesPath: () => "/tmp", readFreeGB: () => 500, inputs: i })({
    cardGB: 1, reservedGB: 0, reservedCards: 0, spendingHere: true, ourWorkRunning: true,
  });

describe("pinMemoryForE2E", () => {
  test("a starved machine holds the floor outside the e2e server", () => {
    expect(floor(pinMemoryForE2E(inputs, {})).reason).not.toBeNull();
  });
  test("the e2e server does not see the machine's memory", () => {
    expect(floor(pinMemoryForE2E(inputs, { TOPICS_E2E: "1" })).reason).toBeNull();
  });
});
