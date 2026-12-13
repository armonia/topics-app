/**
 * @covers MACHINE-35
 */
import { describe, expect, it } from "bun:test";
import {
  cpuGateClosed, daemonReportsResources, effectiveSlots, NODE_RESOURCE_REPORT_VERSION, NODE_CARD_PRICE_MB, NODE_READING_MAX_AGE_MS, NODE_SAFETY_CEILING, NODE_STEP_PER_READING,
  type OverflowMachine,
} from "./dispatch-overflow";

const NOW = 1_800_000_000_000;
const GiB = 1024;
const pc = (o: Partial<OverflowMachine> = {}): OverflowMachine => ({
  id: "pc", name: "PC Windows", kind: "node", online: true, slots: 4, daemonVersion: NODE_RESOURCE_REPORT_VERSION,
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

describe("the rule follows the daemon version: new daemons fail closed, old ones keep main's seats", () => {
  it("version comparison", () => {
    expect(daemonReportsResources(NODE_RESOURCE_REPORT_VERSION)).toBe(true);
    expect(daemonReportsResources("2.5.120")).toBe(true);
    expect(daemonReportsResources("2.6.0")).toBe(true);
    expect(daemonReportsResources("3.0.0")).toBe(true);
    expect(daemonReportsResources("2.5.118")).toBe(false);
    expect(daemonReportsResources("2.4.999")).toBe(false);
    expect(daemonReportsResources("1.9.200")).toBe(false);
    expect(daemonReportsResources("0.0.0")).toBe(false);
    expect(daemonReportsResources("")).toBe(false);
    expect(daemonReportsResources(undefined)).toBe(false);
    expect(daemonReportsResources("garbage")).toBe(false);
  });
  it("a new daemon built with no readings: 0 seats, the declared 4 do not apply", () => {
    const bare: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, slots: 4, daemonVersion: "2.5.120" };
    expect(effectiveSlots(bare, 0, NOW)).toBe(0);
    expect(effectiveSlots({ ...bare, freeMemoryMb: 64 * GiB }, 0, NOW)).toBe(0);
  });
  it("an old or unknown daemon keeps the seats main gave it", () => {
    const old: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, slots: 4, daemonVersion: "0.0.0" };
    expect(effectiveSlots(old, 0, NOW)).toBe(4);
    expect(effectiveSlots({ ...old, daemonVersion: "2.5.90", freeMemoryMb: 4096 + 2 * 150 }, 0, NOW)).toBe(2);
  });
});
