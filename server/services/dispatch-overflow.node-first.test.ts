/**
 * @covers MACHINE-33
 * Overflow order: a free node before the cloud; the cloud only for cloud-only cards or when no node has room.
 */
import { describe, expect, it } from "bun:test";
import { needsMacBridge, pickOverflowMachine, type OverflowChoice, type OverflowMachine } from "./dispatch-overflow";

const node: OverflowMachine = { id: "node-1", name: "node-1", kind: "node", online: true, slots: 50 };
const cloud: OverflowMachine = { id: "cloud", name: "cloud", kind: "cloud", online: true, slots: 8 };
const opts: OverflowChoice = { cloudCredit: true, githubOrigin: true, model: null, load: () => 0 };

describe("MACHINE-33 node before cloud", () => {
  it("free node and free cloud: the node", () => {
    expect(pickOverflowMachine([cloud, node], opts)?.id).toBe("node-1");
  });

  it("node full: the cloud", () => {
    expect(pickOverflowMachine([cloud, node], { ...opts, load: (id) => (id === "node-1" ? 50 : 0) })?.id).toBe("cloud");
  });

  it("node offline: the cloud", () => {
    expect(pickOverflowMachine([cloud, { ...node, online: false }], opts)?.id).toBe("cloud");
  });

  it("a cloud-only card (visual proof) goes to the cloud even with a free node", () => {
    const card = { text: "Fix header", description: "allega screenshot come prova visiva" };
    const cloudOnly = needsMacBridge(card);
    expect(cloudOnly).toBe(true);
    // Same narrowing as overflowCardToFreeSeat: a cloud-only card sees only the cloud.
    const candidates = [node, cloud].filter((m) => !cloudOnly || m.kind === "cloud");
    expect(pickOverflowMachine(candidates, opts)?.id).toBe("cloud");
  });
});
