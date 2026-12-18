/**
 * dispatch-fleet-plan.ts: the fleet admission policy, in one pure place.
 *
 * Cards are admitted on their PREDICTED weight, not on equal seats: a card
 * that runs on the native engine costs a fraction of a CLI card with its
 * gates, and a heavy card costs more. The prediction is the card's own
 * measured peak when one is kept (`card-memory-peaks.ts`), else the price of
 * its kind of work. This is the requests model of Borg and Kubernetes (a
 * card reserves its predicted memory, the machine's budget is the limit) with
 * fractional resources as in Ray (a light card is a fraction of a heavy one).
 *
 * The rules, all of them read by `planFleetRound` and by the dispatcher's own
 * wiring through the same primitives:
 *  - a machine never takes a card whose predicted weight exceeds its free budget;
 *  - a card that delivered (review, waiting for a proof elsewhere) holds nothing;
 *  - queued cards are walked by urgency (higher board priority first, then the
 *    oldest), and a card that does not fit does not block a lighter one behind it;
 *  - a queued card placed by the dispatcher (never one a person pinned) moves to
 *    another eligible machine that has room when its own has none (work stealing).
 */

/** The kind of work a card does, which prices it until it has a measured peak. */
export type WorkKind = "native" | "cli" | "heavy";

/**
 * The price of each kind, in MB. CLI: the measured p90 of a card's check tree
 * (4.0 GB on 22 rounds, `card-live-weight` proposal). Native: the agent lives
 * in the server process, so what remains is its tool calls, a fraction of a
 * gate run. Heavy: a card that takes the machine for builds or suites.
 */
export const WORK_KIND_MB: Readonly<Record<WorkKind, number>> = { native: 1024, cli: 4096, heavy: 6144 };

/**
 * How long a card the dispatcher placed waits on a machine with no room before
 * it may move: a node between two readings counts as full for a minute, and a
 * card must not bounce on that.
 */
export const STEAL_AFTER_MS = 10 * 60_000;

/** How long a card that left a machine stays away from it, so two machines do not trade it. */
export const STEAL_SKIP_MS = 30 * 60_000;

/** Under this, a measured peak is noise (a card read at rest) and the kind price stands. */
export const MIN_MEASURED_MB = 64;

/** The predicted memory of a card, in MB: its measured peak when kept, else the price of its kind. */
export function predictCardMb(card: { kind: WorkKind; measuredPeakMb?: number | null }): number {
  const measured = card.measuredPeakMb ?? null;
  if (measured !== null && Number.isFinite(measured) && measured >= MIN_MEASURED_MB) return Math.ceil(measured);
  return WORK_KIND_MB[card.kind];
}

/** The kind of a board card, from the fields the dispatcher already holds. */
export function workKindOf(card: { dispatchWeight?: string | null; nativeEngine?: boolean }): WorkKind {
  if (card.dispatchWeight === "heavy") return "heavy";
  return card.nativeEngine ? "native" : "cli";
}

/** Whether a card of `cardMb` fits in what a machine has left. */
export function fitsOn(room: { freeMb: number; seatsLeft: number }, cardMb: number): boolean {
  return room.seatsLeft >= 1 && room.freeMb >= cardMb;
}

/** Queue order: higher board priority first (4 = urgent), then the card queued first. */
export function byUrgency(a: { priority: number; queuedAtMs: number }, b: { priority: number; queuedAtMs: number }): number {
  return b.priority - a.priority || a.queuedAtMs - b.queuedAtMs;
}

/** A machine as the planner sees it. */
export interface FleetMachine {
  id: string;
  online: boolean;
  /** The memory the machine gives to cards, in MB (its free memory over its own reserve, with no card running). */
  budgetMb: number;
  /** The most cards it runs at once, whatever their weight (a hard ceiling). */
  maxCards: number;
}

/** A card as the planner sees it. */
export interface FleetCard {
  id: string;
  priority: number;
  kind: WorkKind;
  measuredPeakMb?: number | null;
  /** Where it runs or is queued; `null` = not placed yet. */
  machineId: string | null;
  /** `queued` waits for a start, `working` holds its weight, `delivered` holds nothing. */
  phase: "queued" | "working" | "delivered";
  queuedAtMs: number;
  /** A person pinned the card to `machineId`: it never moves by itself. */
  pinnedByPerson?: boolean;
  /** The machines that can run it (requires, model, origin); absent = every machine. */
  eligible?: readonly string[];
}

export interface FleetRound {
  /** Cards started this round, and where. */
  starts: { cardId: string; machineId: string }[];
  /** Queued cards that left a machine with no room for one that has it. */
  steals: { cardId: string; from: string; to: string }[];
  /** Free memory and seats each machine has left after the round. */
  room: Map<string, { freeMb: number; seatsLeft: number }>;
}

/** What each machine has left, counting only the cards at work (a delivered card holds nothing). */
export function fleetRoom(machines: readonly FleetMachine[], cards: readonly FleetCard[]): Map<string, { freeMb: number; seatsLeft: number }> {
  const room = new Map(machines.map((m) => [m.id, { freeMb: m.budgetMb, seatsLeft: m.maxCards }]));
  for (const c of cards) {
    if (c.phase !== "working" || !c.machineId) continue;
    const r = room.get(c.machineId);
    if (!r) continue;
    r.freeMb -= predictCardMb(c);
    r.seatsLeft -= 1;
  }
  return room;
}

/**
 * Whether a queued card may leave the machine it waits on: only a card the
 * dispatcher placed (a person's pin is an instruction), and only towards a
 * machine with room, which the caller has found.
 */
export function mayStealQueued(card: { pinnedByPerson?: boolean; phase: FleetCard["phase"] }): boolean {
  return card.phase === "queued" && !card.pinnedByPerson;
}

/**
 * One admission round over the whole fleet. Mutates nothing: the caller
 * applies the starts and the steals. The target of a card is its own machine
 * when that has room, else the eligible machine with the most free memory
 * (spreading keeps the headroom of every machine, LeastAllocated in Kubernetes).
 */
export function planFleetRound(machines: readonly FleetMachine[], cards: readonly FleetCard[]): FleetRound {
  const room = fleetRoom(machines, cards);
  const online = new Set(machines.filter((m) => m.online).map((m) => m.id));
  const starts: FleetRound["starts"] = [];
  const steals: FleetRound["steals"] = [];
  const queue = cards.filter((c) => c.phase === "queued").sort(byUrgency);
  for (const card of queue) {
    const mb = predictCardMb(card);
    const fits = (id: string) => online.has(id) && (!card.eligible || card.eligible.includes(id)) && fitsOn(room.get(id)!, mb);
    let target: string | null = null;
    if (card.machineId && fits(card.machineId)) target = card.machineId;
    else if (!card.machineId || mayStealQueued(card)) {
      const candidates = machines.filter((m) => m.id !== card.machineId && fits(m.id));
      candidates.sort((a, b) => room.get(b.id)!.freeMb - room.get(a.id)!.freeMb);
      target = candidates[0]?.id ?? null;
    }
    if (!target) continue;
    const r = room.get(target)!;
    r.freeMb -= mb;
    r.seatsLeft -= 1;
    if (card.machineId && card.machineId !== target) steals.push({ cardId: card.id, from: card.machineId, to: target });
    starts.push({ cardId: card.id, machineId: target });
  }
  return { starts, steals, room };
}
