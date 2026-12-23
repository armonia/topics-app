/**
 * @covers MACHINE-35 MACHINE-45
 */
import { describe, expect, it } from "bun:test";
import {
  cpuGateClosed, createSentLedger, effectiveSlots, overflowMachinesFrom, NODE_CARD_PRICE_MB, NODE_READING_MAX_AGE_MS, NODE_SAFETY_CEILING, NODE_STEP_PER_READING,
  type OverflowMachine,
} from "./dispatch-overflow";
import { WORK_KIND_MB } from "./dispatch-fleet-plan";

const NOW = 1_800_000_000_000;
const GiB = 1024;
const pc = (o: Partial<OverflowMachine> = {}): OverflowMachine => ({
  id: "pc", name: "PC Windows", kind: "node", online: true, slots: 4, resourceReport: true,
  freeMemoryMb: 64 * GiB, cpuBusyPercent: 20, cpuClosed: false, resourcesAtMs: NOW, ...o,
});

describe("a node grows by a step on a fresh reading of RAM and CPU, and fails closed", () => {
  it("no reading of CPU, of RAM, or no timestamp: no new card", () => {
    expect(effectiveSlots(pc({ cpuBusyPercent: undefined, cpuClosed: undefined }), 0, NOW)).toBe(0);
    expect(effectiveSlots(pc({ freeMemoryMb: undefined }), 0, NOW)).toBe(0);
    expect(effectiveSlots(pc({ resourcesAtMs: undefined }), 1, NOW)).toBe(1);
    expect(effectiveSlots(pc({ cpuClosed: undefined }), 0, NOW)).toBe(0);
  });
  it("a reading older than two heartbeats: no new card", () => {
    expect(effectiveSlots(pc({ resourcesAtMs: NOW - NODE_READING_MAX_AGE_MS - 1 }), 2, NOW)).toBe(2);
    expect(effectiveSlots(pc({ resourcesAtMs: NOW - NODE_READING_MAX_AGE_MS }), 2, NOW)).toBe(2 + NODE_STEP_PER_READING);
  });
  it("CPU gate closed (74%): the running cards keep their seats, no new one", () => {
    expect(effectiveSlots(pc({ cpuBusyPercent: 74, cpuClosed: true }), 0, NOW)).toBe(0);
    expect(effectiveSlots(pc({ cpuBusyPercent: 74, cpuClosed: true }), 3, NOW)).toBe(3);
  });
  it("under the threshold: at most +2 per reading, minus the cards already sent on it", () => {
    expect(effectiveSlots(pc(), 0, NOW)).toBe(2);
    expect(effectiveSlots(pc(), 5, NOW)).toBe(7);
    expect(effectiveSlots(pc({ sentSinceReading: 1 }), 5, NOW)).toBe(6);
    expect(effectiveSlots(pc({ sentSinceReading: 2 }), 5, NOW)).toBe(5);
  });
  it("the RAM bounds the step at the card price (4 GB until the measured weight), over the 4 GB reserve", () => {
    expect(effectiveSlots(pc({ freeMemoryMb: 4096 + NODE_CARD_PRICE_MB }), 0, NOW)).toBe(1);
    expect(effectiveSlots(pc({ freeMemoryMb: 4096 + NODE_CARD_PRICE_MB - 1 }), 3, NOW)).toBe(3);
  });
  // @covers MACHINE-45
  it("the RAM is priced at the card's predicted weight: a native card fits where a CLI card does not", () => {
    const free = 4096 + NODE_CARD_PRICE_MB + 2 * WORK_KIND_MB.native;
    expect(effectiveSlots(pc({ freeMemoryMb: free }), 0, NOW, WORK_KIND_MB.cli)).toBe(1);
    expect(effectiveSlots(pc({ freeMemoryMb: free }), 0, NOW, WORK_KIND_MB.native)).toBe(2);
    expect(effectiveSlots(pc({ freeMemoryMb: 4096 + WORK_KIND_MB.native }), 0, NOW, WORK_KIND_MB.heavy)).toBe(0);
  });
  it("declared 80: never past the cap", () => {
    expect(effectiveSlots(pc({ slots: 80 }), NODE_SAFETY_CEILING - 1, NOW)).toBe(NODE_SAFETY_CEILING);
    expect(effectiveSlots(pc({ slots: 80 }), 80, NOW)).toBe(NODE_SAFETY_CEILING);
  });
  it("declared 0 stays a drain", () => {
    expect(effectiveSlots(pc({ slots: 0 }), 2, NOW)).toBe(0);
  });
});

describe("CPU hysteresis: closes at 60, reopens only under 50", () => {
  it("61 then 59: still closed", () => {
    const after61 = cpuGateClosed(61, false);
    expect(after61).toBe(true);
    expect(cpuGateClosed(59, after61)).toBe(true);
    expect(cpuGateClosed(50, true)).toBe(true);
    expect(cpuGateClosed(49, true)).toBe(false);
  });
  it("open stays open up to 59, closes at 60", () => {
    expect(cpuGateClosed(59, false)).toBe(false);
    expect(cpuGateClosed(60, false)).toBe(true);
  });
});

describe("the rule follows the declared capability: a daemon that declares the report fails closed, others keep main's seats", () => {
  it("a declaring daemon built with no readings: 0 seats, the declared 4 do not apply", () => {
    const bare: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, slots: 4, resourceReport: true };
    expect(effectiveSlots(bare, 0, NOW)).toBe(0);
    expect(effectiveSlots({ ...bare, freeMemoryMb: 64 * GiB }, 0, NOW)).toBe(0);
  });
  it("a daemon that does not declare it keeps the seats main gave it", () => {
    const old: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, slots: 4 };
    expect(effectiveSlots(old, 0, NOW)).toBe(4);
    expect(effectiveSlots({ ...old, freeMemoryMb: 4096 + 2 * 150 }, 0, NOW)).toBe(2);
  });
  it("the machine list carries the capability, and the gauge note for the rest", () => {
    const row = { id: "n", name: "N", baseUrl: "http://n", status: "online", capabilities: null };
    const [declares] = overflowMachinesFrom({ rows: [{ ...row, resourceReport: true }], isCloud: () => false, cloudEnabled: false, environmentOk: null, wakeable: false });
    const [older] = overflowMachinesFrom({ rows: [row], isCloud: () => false, cloudEnabled: false, environmentOk: null, wakeable: false });
    expect(declares!.resourceReport).toBe(true);
    expect(declares!.daemonOutdated).toBeUndefined();
    expect(older!.resourceReport).toBeUndefined();
    expect(older!.daemonOutdated).toBe(true);
  });
});

describe("two dispatch rounds on the same reading share one step", () => {
  it("the second round adds nothing once the first sent 2; a new reading opens 2 again", () => {
    const ledger = createSentLedger();
    let running = 0;
    for (let round = 0; round < 2; round++) {
      for (;;) {
        const m = ledger.withSent(pc());
        if (running >= effectiveSlots(m, running, NOW)) break;
        ledger.noteSent(m);
        running++;
      }
    }
    expect(running).toBe(NODE_STEP_PER_READING);
    const next = ledger.withSent(pc({ resourcesAtMs: NOW + 30_000 }));
    expect(effectiveSlots(next, running, NOW + 30_000)).toBe(running + NODE_STEP_PER_READING);
  });
});
