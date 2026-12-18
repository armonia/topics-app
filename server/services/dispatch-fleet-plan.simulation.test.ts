/**
 * @covers MACHINE-45 MACHINE-46 MACHINE-47 MACHINE-48
 *
 * The acceptance simulation of card 5aa64019: three machines, twenty cards of
 * different weight, rounds of the fleet planner with deliveries in between.
 */
import { describe, expect, it } from "bun:test";
import {
  fleetRoom, planFleetRound, predictCardMb, workKindOf, WORK_KIND_MB,
  type FleetCard, type FleetMachine, type WorkKind,
} from "./dispatch-fleet-plan";

const GiB = 1024;
const MACHINES: FleetMachine[] = [
  { id: "mac", online: true, budgetMb: 10 * GiB, maxCards: 12 },
  { id: "node", online: true, budgetMb: 16 * GiB, maxCards: 13 },
  { id: "cloud", online: true, budgetMb: 32 * GiB, maxCards: 31 },
];

const KINDS: WorkKind[] = ["native", "cli", "heavy", "native", "cli"];

/** Twenty cards: mixed kinds, some with a measured peak, mixed priorities, a few bound to one machine. */
function twentyCards(): FleetCard[] {
  return Array.from({ length: 20 }, (_, i) => ({
    id: `c${i}`,
    priority: i === 17 ? 4 : i % 3 === 0 ? 1 : 2,
    kind: KINDS[i % KINDS.length]!,
    measuredPeakMb: i % 4 === 0 ? 300 + i * 100 : null,
    // The night case: six cards queued on the node by the dispatcher.
    machineId: i < 6 ? "node" : null,
    phase: "queued" as const,
    queuedAtMs: i,
    eligible: i === 9 ? ["mac"] : undefined,
  }));
}

/** Applies a round: started cards work where the planner put them. */
function apply(cards: FleetCard[], machines: FleetMachine[]): ReturnType<typeof planFleetRound> {
  const round = planFleetRound(machines, cards);
  for (const s of round.starts) {
    const c = cards.find((x) => x.id === s.cardId)!;
    c.machineId = s.machineId;
    c.phase = "working";
  }
  return round;
}

function usedMb(cards: readonly FleetCard[], machineId: string): number {
  return cards.filter((c) => c.phase === "working" && c.machineId === machineId).reduce((n, c) => n + predictCardMb(c), 0);
}

/** A queued card some eligible online machine could take now: the planner must never leave one. */
function strandedCards(cards: readonly FleetCard[], machines: readonly FleetMachine[]): string[] {
  const room = fleetRoom(machines, cards);
  return cards.filter((c) => c.phase === "queued" && machines.some((m) => m.online
    && (!c.eligible || c.eligible.includes(m.id))
    && (!c.pinnedByPerson || m.id === c.machineId)
    && room.get(m.id)!.seatsLeft >= 1 && room.get(m.id)!.freeMb >= predictCardMb(c))).map((c) => c.id);
}

describe("fleet admission on predicted weight: 3 machines, 20 cards", () => {
  it("no machine goes over its memory budget, round after round, with deliveries in between", () => {
    const cards = twentyCards();
    for (let round = 0; round < 8; round++) {
      apply(cards, MACHINES);
      for (const m of MACHINES) expect(usedMb(cards, m.id)).toBeLessThanOrEqual(m.budgetMb);
      // Two cards deliver each round.
      cards.filter((c) => c.phase === "working").slice(0, 2).forEach((c) => { c.phase = "delivered"; });
    }
    expect(cards.every((c) => c.phase !== "queued")).toBe(true);
  });

  it("no card stays queued while another eligible machine has room: the node's queue is stolen", () => {
    const machines = MACHINES.map((m) => m.id === "node" ? { ...m, budgetMb: 4 * GiB } : m);
    const cards = twentyCards();
    // The node is full of cards at work: the six queued there must not wait for it.
    for (let i = 0; i < 1; i++) cards.push({ id: `busy${i}`, priority: 2, kind: "cli", machineId: "node", phase: "working", queuedAtMs: -1 });
    const round = apply(cards, machines);
    expect(strandedCards(cards, machines)).toEqual([]);
    const stolen = round.steals.filter((s) => s.from === "node").map((s) => s.cardId).sort();
    expect(stolen.length).toBeGreaterThan(0);
    for (const id of stolen) expect(cards.find((c) => c.id === id)!.machineId).not.toBe("node");
  });

  it("a card a person pinned stays on its machine even when it is full", () => {
    const machines = MACHINES.map((m) => m.id === "node" ? { ...m, budgetMb: 0 } : m);
    const cards = twentyCards().map((c) => c.machineId === "node" ? { ...c, pinnedByPerson: true } : c);
    const round = apply(cards, machines);
    expect(round.steals).toEqual([]);
    expect(cards.filter((c) => c.machineId === "node").every((c) => c.phase === "queued")).toBe(true);
  });

  it("a delivered card frees its room within one round", () => {
    const machines: FleetMachine[] = [
      { id: "mac", online: true, budgetMb: 4 * GiB, maxCards: 1 },
      { id: "node", online: true, budgetMb: 4 * GiB, maxCards: 1 },
      { id: "cloud", online: true, budgetMb: 4 * GiB, maxCards: 1 },
    ];
    const cards = twentyCards().map((c) => ({ ...c, machineId: null, eligible: undefined }));
    apply(cards, machines);
    const waiting = cards.filter((c) => c.phase === "queued").length;
    expect(waiting).toBe(17);
    const delivered = cards.find((c) => c.phase === "working" && c.machineId === "node")!;
    delivered.phase = "delivered";
    const next = apply(cards, machines);
    expect(next.starts.map((s) => s.machineId)).toEqual(["node"]);
    expect(cards.filter((c) => c.phase === "queued").length).toBe(waiting - 1);
  });

  it("an urgent card starts before the normal ones, even when it was queued last", () => {
    const machines: FleetMachine[] = [
      { id: "mac", online: true, budgetMb: 6 * GiB, maxCards: 1 },
      { id: "node", online: true, budgetMb: 0, maxCards: 0 },
      { id: "cloud", online: false, budgetMb: 32 * GiB, maxCards: 31 },
    ];
    const cards = twentyCards().map((c) => ({ ...c, machineId: null, eligible: undefined }));
    const round = apply(cards, machines);
    expect(round.starts.map((s) => s.cardId)).toEqual(["c17"]);
    expect(cards.find((c) => c.id === "c17")!.priority).toBe(4);
  });

  it("light cards are not held behind a heavy one that does not fit", () => {
    const machines: FleetMachine[] = [{ id: "mac", online: true, budgetMb: 3 * GiB, maxCards: 10 }];
    const cards: FleetCard[] = [
      { id: "heavy", priority: 2, kind: "heavy", machineId: null, phase: "queued", queuedAtMs: 0 },
      { id: "light1", priority: 2, kind: "native", machineId: null, phase: "queued", queuedAtMs: 1 },
      { id: "light2", priority: 2, kind: "native", machineId: null, phase: "queued", queuedAtMs: 2 },
    ];
    expect(planFleetRound(machines, cards).starts.map((s) => s.cardId)).toEqual(["light1", "light2"]);
  });
});

describe("predicted weight", () => {
  it("is the measured peak when kept, else the price of the kind of work", () => {
    expect(predictCardMb({ kind: "cli", measuredPeakMb: 1500 })).toBe(1500);
    expect(predictCardMb({ kind: "cli", measuredPeakMb: null })).toBe(WORK_KIND_MB.cli);
    expect(predictCardMb({ kind: "native", measuredPeakMb: 2 })).toBe(WORK_KIND_MB.native);
    expect(workKindOf({ dispatchWeight: "heavy", nativeEngine: true })).toBe("heavy");
    expect(workKindOf({ nativeEngine: true })).toBe("native");
    expect(workKindOf({})).toBe("cli");
  });
});
