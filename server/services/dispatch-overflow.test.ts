/**
 * @covers KANBAN-132
 */
import { describe, expect, it } from "bun:test";
import { effectiveSlots, overflowMachinesFrom, RAM_NOT_REPORTED, type OverflowMachineRow } from "./dispatch-overflow";

const isCloud = (url: string) => url.startsWith("claude-cloud:");
const from = (row: Partial<OverflowMachineRow>) =>
  overflowMachinesFrom({
    rows: [{ id: "n1", name: "Node", baseUrl: "https://node.local", status: "online", slots: 6, ...row }],
    isCloud, cloudEnabled: true, environmentOk: true, wakeable: false,
  })[0]!;

describe("a small node does not promise seats it does not have", () => {
  it("6 declared slots and free RAM for 2 cards admit 2", () => {
    // reserve 4096 + 2 x 1700 working MB
    const node = from({ freeMemoryMb: 4096 + 2 * 1700 });
    expect(node.freeMemoryMb).toBe(4096 + 2 * 1700);
    expect(effectiveSlots(node)).toBe(2);
  });

  it("a node with plenty of RAM stays at its declared slots", () => {
    expect(effectiveSlots(from({ freeMemoryMb: 64 * 1024 }))).toBe(6);
  });

  it("no RAM figure: the declared slots apply and the line says so", () => {
    const node = from({});
    expect(node.freeMemoryMb).toBeUndefined();
    expect(node.ramNote).toBe(RAM_NOT_REPORTED);
    expect(effectiveSlots(node)).toBe(6);
  });
});
