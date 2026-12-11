/**
 * @covers KANBAN-132
 */
import { describe, expect, it } from "bun:test";
import { diskUnderFloorNote, effectiveSlots, overflowMachinesFrom, RAM_NOT_REPORTED, type OverflowMachineRow } from "./dispatch-overflow";

const isCloud = (url: string) => url.startsWith("claude-cloud:");
const from = (row: Partial<OverflowMachineRow>) =>
  overflowMachinesFrom({
    rows: [{ id: "n1", name: "Node", baseUrl: "https://node.local", status: "online", slots: 6, ...row }],
    isCloud, cloudEnabled: true, environmentOk: true, wakeable: false,
  })[0]!;

describe("a small node does not promise seats it does not have", () => {
  it("6 declared slots and free RAM for 2 cards admit 2", () => {
    // reserve 4096 + 2 x 150 working MB
    const node = from({ freeMemoryMb: 4096 + 2 * 150 });
    expect(node.freeMemoryMb).toBe(4096 + 2 * 150);
    expect(effectiveSlots(node)).toBe(2);
  });

  it("9 GB free and 3 declared slots admit more than 3 reasoning cards", () => {
    expect(effectiveSlots(from({ slots: 3, freeMemoryMb: 9 * 1024 }))).toBeGreaterThan(3);
  });

  it("a node with plenty of RAM stays at its declared slots", () => {
    expect(effectiveSlots(from({ freeMemoryMb: 64 * 1024 }))).toBe(50);
  });

  it("no RAM figure: the declared slots apply and the line says so", () => {
    const node = from({});
    expect(node.freeMemoryMb).toBeUndefined();
    expect(node.ramNote).toBe(RAM_NOT_REPORTED);
    expect(effectiveSlots(node)).toBe(6);
  });

  it("a loaded node: the reported RAM is what is LEFT, so running cards add to it", () => {
    // RAM left for 1 more card on a node that already runs 2: the node holds 3, not 1
    const node = from({ freeMemoryMb: 4096 + 1 * 150 });
    expect(effectiveSlots(node, 0)).toBe(1);
    expect(effectiveSlots(node, 1)).toBe(2);
    expect(effectiveSlots(node, 2)).toBe(3);
  });

  it("an empty-RAM node still keeps the cards it runs, and the declared slots stay the ceiling", () => {
    expect(effectiveSlots(from({ freeMemoryMb: 100 }), 3)).toBe(3);
    expect(effectiveSlots(from({ freeMemoryMb: 64 * 1024 }), 5)).toBe(50);
  });
});

describe("a node with a nearly full disk takes no new card", () => {
  it("under the disk floor the seats are 0, whatever RAM and slots say", () => {
    const node = from({ freeDiskGb: 5, freeMemoryMb: 64 * 1024 });
    expect(node.freeDiskGb).toBe(5);
    expect(effectiveSlots(node)).toBe(0);
  });

  it("the closed node says why on its line, so the 0 seats are never silent", () => {
    expect(from({ freeDiskGb: 5 }).diskNote).toBe(diskUnderFloorNote(5));
    expect(diskUnderFloorNote(5)).toBe("disco: 5 GB liberi, sotto il pavimento di 12"); // allow-italian: the text a person reads
    expect(from({ freeDiskGb: 200 }).diskNote).toBeUndefined();
    expect(from({}).diskNote).toBeUndefined();
  });

  it("enough free disk, or no figure, leaves the seats alone", () => {
    expect(effectiveSlots(from({ freeDiskGb: 200 }))).toBe(6);
    expect(effectiveSlots(from({}))).toBe(6);
  });
});
