/**
 * A card pinned to a machine that cannot run it (zero slots, or offline with no
 * way to wake it) moves to an allowed machine instead of waiting for ever.
 * Card b2b33bf0.
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { harness, dispatch, flush } from "./task-dispatcher-remote-node-test-support";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LifecycleHookRunner } from "./lifecycle-hooks";
import { machineForbidden, overflowMachinesFrom, pickNodeToWake, pickOverflowMachine, pickReassignTarget, type OverflowMachine } from "./dispatch-overflow";
import { createWakeBreaker, createWakeProbe, wakeBreaker } from "./wake-breaker";

const FORBIDDEN = "node-1";
const ALLOWED = "node-2";

function machines(over: Partial<Record<string, Partial<OverflowMachine>>> = {}): OverflowMachine[] {
  return [
    { id: FORBIDDEN, name: "first", kind: "node", online: false, wakeable: false, slots: 0, ...over[FORBIDDEN] },
    { id: ALLOWED, name: "second", kind: "node", online: true, wakeable: false, slots: 2, ...over[ALLOWED] },
  ];
}

function setup(list: OverflowMachine[]) {
  const h = harness({}, { overflowMachines: () => list });
  h.db.run("INSERT INTO machines (id) VALUES (?)", [ALLOWED]);
  return h;
}

describe("machineForbidden, cloud row", () => {
  it("a cloud whose account is refused forbids a card pinned there; a merely offline one does not", () => {
    expect(machineForbidden({ id: "c", name: "c", kind: "cloud", online: false, refused: true })).toBe(true);
    expect(machineForbidden({ id: "c", name: "c", kind: "cloud", online: false })).toBe(false);
  });
  it("overflowMachinesFrom marks the cloud refused only on a definite `false`", () => {
    const rows = [{ id: "c", name: "c", baseUrl: "claude-cloud://", status: "online" }];
    const mk = (environmentOk: boolean | null) => overflowMachinesFrom({ rows, isCloud: () => true, cloudEnabled: true, environmentOk, wakeable: false })[0]!;
    expect(mk(false)).toMatchObject({ online: false, refused: true });
    expect(mk(null).refused).toBeUndefined();
    expect(mk(true).online).toBe(true);
  });
});

describe("machineForbidden", () => {
  it("zero slots, or offline with nothing to wake it, is forbidden", () => {
    const [zero, ok] = machines();
    expect(machineForbidden(zero!)).toBe(true);
    expect(machineForbidden(ok!)).toBe(false);
    expect(machineForbidden({ id: "x", name: "x", kind: "node", online: false })).toBe(true);
    expect(machineForbidden({ id: "x", name: "x", kind: "node", online: false, wakeable: true })).toBe(false);
    expect(machineForbidden({ id: "x", name: "x", kind: "node", online: false, wakeable: true }, () => true)).toBe(true);
    expect(machineForbidden({ id: "x", name: "x", kind: "cloud", online: false })).toBe(false);
  });

  it("an ONLINE node with its wake breaker open is forbidden and never chosen", () => {
    const node: OverflowMachine = { id: "x", name: "x", kind: "node", online: true, slots: 2 };
    expect(machineForbidden(node)).toBe(false);
    expect(machineForbidden(node, () => true)).toBe(true);
    const opts = { cloudCredit: false, githubOrigin: false, model: null, load: () => 0 };
    expect(pickOverflowMachine([node], { ...opts, wakeBlocked: () => true })).toBeNull();
    expect(pickOverflowMachine([node], { ...opts, wakeBlocked: () => false })?.id).toBe("x");
  });

  it("an online cloud with a breaker open is not chosen either: the overflow or the reassignment falls to the node", () => {
    const cloud: OverflowMachine = { id: "c", name: "c", kind: "cloud", online: true };
    const node: OverflowMachine = { id: "x", name: "x", kind: "node", online: true, slots: 2 };
    const opts = { cloudCredit: true, githubOrigin: true, model: null, load: () => 0 };
    expect(pickOverflowMachine([cloud, node], opts)?.id).toBe("c");
    expect(pickOverflowMachine([cloud, node], { ...opts, wakeBlocked: (id) => id === "c" })?.id).toBe("x");
    expect(pickOverflowMachine([cloud], { ...opts, wakeBlocked: () => true })).toBeNull();
    expect(pickReassignTarget([cloud, node, ...machines()], FORBIDDEN, { ...opts, wakeBlocked: (id) => id === "c" })?.id).toBe("x");
  });

  it("the target skips the forbidden machine and one with no room", () => {
    const opts = { cloudCredit: false, githubOrigin: false, model: null };
    expect(pickReassignTarget(machines(), FORBIDDEN, { ...opts, load: () => 0 })?.id).toBe(ALLOWED);
    expect(pickReassignTarget(machines(), FORBIDDEN, { ...opts, load: () => 2 })).toBeNull();
  });
});

describe("dispatcher: card pinned to a forbidden machine", () => {
  it("moves to the online machine with free slots", async () => {
    const h = setup(machines());
    h.seed();
    await dispatch(h);
    expect(h.task().machineId).toBe(ALLOWED);
    expect(h.comments().some((c) => c.kind === "service" && c.content.includes("first") && c.content.includes("second"))).toBe(true);
    await dispatch(h);
    expect(h.task().dispatchError).not.toBe("node_unreachable");
    expect(h.calls).toContain("create");
  });

  it("goes back to this machine when no allowed machine has room", async () => {
    const h = setup(machines({ [ALLOWED]: { slots: 0 } }));
    h.seed();
    await dispatch(h);
    await flush();
    expect(h.task().machineId).toBeNull();
  });

  it("a card pinned to an ONLINE node whose breaker is open moves to the allowed machine", async () => {
    const h = setup(machines({ [FORBIDDEN]: { online: true, slots: 2 } }));
    h.seed();
    wakeBreaker.success(FORBIDDEN);
    wakeBreaker.failure(FORBIDDEN);
    wakeBreaker.failure(FORBIDDEN);
    try {
      await dispatch(h);
      expect(h.task().machineId).toBe(ALLOWED);
    } finally { wakeBreaker.success(FORBIDDEN); }
  });

  it("an offline node that can be woken keeps its card", async () => {
    const h = setup(machines({ [FORBIDDEN]: { slots: undefined, wakeable: true } }));
    h.seed();
    await dispatch(h);
    expect(h.task().machineId).toBe(FORBIDDEN);
  });
});

describe("nodeStatus carries the RAM note", () => {
  it("a node with no RAM figure keeps its declared seats and the note reaches the capacity line", () => {
    const h = setup(machines({ [ALLOWED]: { online: true, slots: 4, ramNote: "RAM non riportata" } })); // allow-italian: the text a person reads
    const node = h.dispatcher.nodeStatus().find((n) => n.id === ALLOWED)!;
    expect(node.slots).toBe(4);
    expect(node.ramNote).toBe("RAM non riportata"); // allow-italian: the text a person reads
  });
});

describe("ee28 waking a node is separate from giving it a card", () => {
  const PC = "node-wake-probe";
  it("pickOverflowMachine never returns a sleeping node; pickNodeToWake does, only when due", () => {
    const sleeping: OverflowMachine = { id: PC, name: "pc", kind: "node", online: false, wakeable: true, slots: 2 };
    const opts = { cloudCredit: false, githubOrigin: false, model: null, load: () => 0 };
    expect(pickOverflowMachine([sleeping], opts)).toBeNull();
    expect(pickNodeToWake([sleeping], { model: null, load: () => 0, due: () => true })?.id).toBe(PC);
    expect(pickNodeToWake([sleeping], { model: null, load: () => 0, due: () => false })).toBeNull();
  });
  it("an ONLINE node whose node-prep failed once gets no card until it beats again", async () => {
    wakeBreaker.success(PC);
    wakeBreaker.failure(PC);
    try {
      const list: OverflowMachine[] = [
        { id: FORBIDDEN, name: "first", kind: "node", online: false, wakeable: false, slots: 0 },
        { id: PC, name: "PC Windows", kind: "node", online: true, slots: 2 },
      ];
      const h = harness({}, { overflowMachines: () => list });
      h.db.run("INSERT INTO machines (id) VALUES (?)", [PC]);
      h.seed();
      await dispatch(h);
      await flush();
      expect(h.task().machineId).not.toBe(PC);
    } finally { wakeBreaker.success(PC); }
  });
});

describe("ee28 the last wake and its outcome survive a restart", () => {
  it("a single failed wake (window never opened) still counts after a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "breakers-"));
    const file = join(dir, "node-breakers.json");
    try {
      const before = createWakeBreaker("wake");
      before.persistTo(file);
      before.failure("n1");
      const after = createWakeBreaker("wake");
      after.persistTo(file);
      expect(after.hasFailed("n1")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("an expired window still counts as a failed wake after a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "breakers-"));
    const file = join(dir, "node-breakers.json");
    try {
      let now = 1_000_000;
      const before = createWakeBreaker("wake", () => now);
      before.persistTo(file);
      before.failure("n1");
      before.failure("n1");
      now += 5 * 3_600_000;
      const after = createWakeBreaker("wake", () => now);
      after.persistTo(file);
      expect(after.isOpen("n1")).toBe(false);
      expect(after.hasFailed("n1")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("the wake probe keeps its last attempt and its backoff across a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "breakers-"));
    const file = join(dir, "node-breakers.json");
    try {
      let now = 1_000_000;
      const before = createWakeProbe(() => now);
      before.persistTo(file);
      before.begin("n1");
      now += 3_600_000 + 1;
      expect(before.due("n1")).toBe(true);
      before.begin("n1");
      const after = createWakeProbe(() => now);
      after.persistTo(file);
      now += 3_600_000 + 1;
      expect(after.due("n1")).toBe(false);
      now += 3_600_000;
      expect(after.due("n1")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
