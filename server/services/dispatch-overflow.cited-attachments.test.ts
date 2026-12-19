/**
 * @covers MACHINE-52
 */
// A card that cites another card's attachments needs this machine's media folder: a node never has it.
import { describe, expect, it } from "bun:test";
import { bridgeCovers, type BridgeConfig } from "./mac-bridge";
import { macOnlyMatch, overflowEligible } from "./dispatch-overflow";

const base = { machineId: null, text: "Apply the patch" };

describe("a card citing another card's attachments", () => {
  it("stays on this machine instead of going to a node", () => {
    const task = { ...base, description: "Apply the patch and the test attached to dc2c9a57." };
    expect(macOnlyMatch(task)).not.toBeNull();
    expect(overflowEligible(task, { dispatchOverflow: true }, "mac")).toBe(false);
  });
  it("Italian wording is caught too", () => {
    expect(macOnlyMatch({ description: "applica la patch e il test allegati a dc2c9a57" })).not.toBeNull();
  });
  it("a plain card id with no attachment word is not held", () => {
    expect(macOnlyMatch({ description: "see card dc2c9a57 for context" })).toBeNull();
  });
  it("declaring requires (even empty) frees it", () => {
    const task = { ...base, description: "patch attached to dc2c9a57", requires: [] as string[] };
    expect(overflowEligible(task, { dispatchOverflow: true }, "mac")).toBe(true);
  });
  it("the bridge does not cover it either: the cloud would get no attachments", () => {
    const task = { ...base, description: "Apply the patch attached to dc2c9a57." };
    expect(bridgeCovers({ enabled: true } as BridgeConfig, task)).toBe(false);
    const covers = (t: { text?: string | null; description?: string | null }) => bridgeCovers({ enabled: true } as BridgeConfig, t);
    expect(overflowEligible(task, { dispatchOverflow: true }, "mac", undefined, { covers })).toBe(false);
  });
});
