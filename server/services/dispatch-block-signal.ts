/**
 * THE MACHINE-WIDE BLOCK, said out loud where the card can read it.
 *
 * The tick reads two blocks once per round and then skips EVERY card: the
 * resource floor (`dispatchResourceBlock`: disk or RAM under the floor) and the
 * 24h spend cap (`SpendBrake.dayBlock`). Both are properties of the machine,
 * not of a row, so nothing in the `tasks` table records them and the card
 * mapper had no way to know. It fell through to the queue branch and wrote "in
 * coda, la prossima" on a board that had not moved in hours.
 *
 * Why a process singleton and not a column: the fact IS about this process's
 * machine, it changes every ten seconds, and it is the same answer for every
 * board. A column would be a write per tick to say what a variable says for
 * free, and after a crash it would keep claiming a disk that is no longer full.
 * The dispatcher sets it every tick (including back to `null` when the block
 * lifts), so it never outlives the thing it describes.
 *
 * With no dispatcher running - a test that builds the tasks service on its own,
 * a headless import - it stays `null` and the mapper behaves exactly as before.
 */

import { machineNoun } from "./turn-ceiling";

/**
 * Which of the three machine-wide blocks fired.
 *
 * `resources` is the hard floor (disk or RAM under a fixed line), `pressure`
 * is the opt-in "by resources" cap (load or memory over the threshold the
 * person chose), `spend` is the 24h bill, `plan` is the subscription's
 * five-hour window nearly gone. Different kinds for brakes that look alike on
 * purpose: the card mapper gives them different tones, because one is a wait
 * that dissolves by itself and the other is not.
 */
export type DispatchBlockKind = "resources" | "pressure" | "spend" | "plan" | "paused";

/** Why a card waits under the machine-wide turn ceiling, on the card and in its thread. */
export const MACHINE_TURNS_FULL = `Il ${machineNoun()} è pieno: troppi turni al lavoro insieme. Riparte appena si libera un posto, o passa a un'altra macchina.`; // allow-italian: task queue reason

/** The same wait while the machine is hot (`machine-heat.ts`). */
export const MACHINE_HOT = `Il ${machineNoun()} è molto carico: la card aspetta che scenda e riparte da sola, o passa a un'altra macchina.`; // allow-italian: task queue reason

export interface DispatchBlock {
  kind: DispatchBlockKind;
  /**
   * The sentence the block composed for itself, numbers included ("2.1 GB
   * available, under the floor of 3 GB"). It travels because the numbers are
   * the answer, and nobody downstream can measure this machine again.
   */
  reason: string;
}

let current: DispatchBlock | null = null;

/** The tick's verdict for this round. `null` clears it: the block has lifted. */
export function setDispatchBlock(block: DispatchBlock | null): void {
  current = block;
}

/** What is holding the whole queue right now, or `null` if nothing is. */
export function currentDispatchBlock(): DispatchBlock | null {
  return current;
}

/**
 * THE MEMORY GATE IN NUMBERS, for the card that waits on it.
 *
 * A card held by the memory queue carries the code `waiting-memory` on its row
 * (KANBAN-97), not a sentence: the chip read "the machine is out of room" with
 * the code itself at the end of the tooltip, and nobody looking at the board
 * could tell how far the machine was from starting it. The two numbers the gate
 * decides on travel here, measured by the dispatcher each round: the line a
 * card needs (`needGB`, the floor plus the price of a card plus what is held
 * for the turns just started) and the lowest free reading of the window
 * (`freeGB`, `null` while the window is still filling).
 *
 * Same discipline as `current`: a process singleton, overwritten every round,
 * `null` with no dispatcher. The card then says it is waiting for memory
 * without a number, never with a stale one.
 */
export interface MemoryWait {
  needGB: number;
  freeGB: number | null;
}

let memoryWait: MemoryWait | null = null;

/** The gate's numbers for this round; `null` when it could not measure. */
export function setMemoryWait(next: MemoryWait | null): void {
  memoryWait = next;
}

/** What a card waiting for memory needs, and what the machine has. */
export function currentMemoryWait(): MemoryWait | null {
  return memoryWait;
}

/**
 * A RESUME HELD BY THE MACHINE carries its own block, not the one above.
 *
 * `resume` puts the `queued` chip on an In-progress card when the floor, the
 * 24h spend or the budget holds it, and it re-evaluates that hold on its own
 * timer every few seconds. The block the TICK publishes is not that answer: the
 * tick runs only on boards with queued todos, and it returns before publishing
 * on a paused board or with dispatch off. Empty the queue by hand or pause the
 * board during a floor night, and the published block stays at a floor that has
 * cleared: the held card read "memory almost gone" about memory that was back.
 *
 * So the hold writes its block here, keyed by the card, just before it writes
 * the chip, and the mapper believes it only while the ROW still carries the same
 * sentence (`dispatch_error`). The resume that finds room, the one held by the
 * cap alone and every other writer of that chip write another sentence or none,
 * so a leftover entry cannot speak: it is exactly as fresh as the row. After a
 * restart the map is empty and the card says nothing until its resume holds again.
 */
const heldResumes = new Map<string, DispatchBlock>();

/** The block that holds this card's resume right now; `null` = none of the machine's. */
export function setHeldResumeBlock(taskId: string, block: DispatchBlock | null): void {
  if (block) heldResumes.set(taskId, block);
  else heldResumes.delete(taskId);
}

/** The held resume's block, only while the row still says its sentence. */
export function heldResumeBlock(taskId: string, rowReason: string | null | undefined): DispatchBlock | null {
  const held = heldResumes.get(taskId);
  return held && rowReason != null && held.reason === rowReason ? held : null;
}

/**
 * The 24h spend fragment as the card reads it. `dayBlock` returns the FRAGMENT
 * its log line embeds ("consumo: ≈12,3% sett. nelle ultime 24h su un tetto di ≈10,0% sett."), and a   allow-italian: the quoted fragment the brake returns
 * fragment dropped alone on a card reads like a truncated string. One sentence
 * for the todo card and the held resume, so the two cannot drift apart.
 */
export function daySpendSentence(daySpendBlock: string): string {
  return `Tetto di consumo giornaliero raggiunto (${daySpendBlock.replace(/^consumo:\s*/, "")}). `
    + "Non parte niente su nessuna board finché la finestra delle 24 ore non scorre, "   // allow-italian: the sentence shown on the card
    + "oppure finché non alzi il tetto dalle impostazioni della board.";                 // allow-italian: the sentence shown on the card
}

/**
 * The tick's verdict, published and turned into the line for the thread.
 *
 * Both arguments come straight out of the two brakes the tick already reads
 * once per round (`admissionBlock()` and `SpendBrake.dayBlock()`); this is the
 * one place that decides which of them wins and what it READS like, so the chip
 * and the thread line cannot drift apart.
 *
 * The spend one is re-composed (`daySpendSentence`). The floor's message is
 * already a sentence, with its numbers, and it travels as it is.
 *
 * THE ORDER, when more than one holds: floor, then spend, then pressure. The
 * floor wins over pressure because a full disk does not reabsorb itself while
 * load does: showing "load over the threshold, it restarts by itself" on a
 * machine whose SQLite writes are about to fail would promise a restart that
 * never comes. Spend wins over pressure for the same reason on the other axis:
 * the bill does not go down by waiting, and the sentence that says what to do
 * (raise the cap) must not be hidden behind a wait that will pass anyway.
 *
 * Returns the sentence to write in the thread, or `null` when nothing is
 * holding the queue.
 */
export function publishDispatchBlock(
  resourceFloor: string | null,
  daySpendBlock: string | null,
  /** The "by resources" verdict, already a full sentence with its numbers
   *  (see `machinePressureMessage` in the dispatcher). Absent or `null` when
   *  the mode is off or the machine is under its thresholds. */
  pressureBlock: string | null = null,
  /** The plan's five-hour window over the dispatch threshold, already a full
   *  sentence with the percentage and the reset hour (see `tick`). Null when
   *  there is no reading, or the window is under the threshold. */
  planBlock: string | null = null,
): string | null {
  const spend = daySpendBlock ? daySpendSentence(daySpendBlock) : null;
  setDispatchBlock(
    resourceFloor ? { kind: "resources", reason: resourceFloor }
      : spend ? { kind: "spend", reason: spend }
        : planBlock ? { kind: "plan", reason: planBlock }
          : pressureBlock ? { kind: "pressure", reason: pressureBlock }
            : null,
  );
  return resourceFloor ?? spend ?? planBlock ?? pressureBlock;
}

/**
 * A SLEEPING NODE BEING WOKEN FOR A CARD: the card stays queued (or goes elsewhere) and says
 * why. Keyed by the card, written by the overflow round that probed the node, cleared when
 * the card finds a seat. After a restart the map is empty until the next round writes it.
 */
const nodeWakings = new Map<string, { node: string; nextAt: string }>();

export function setNodeWaking(taskId: string, note: { node: string; nextAt: string } | null): void {
  if (note) nodeWakings.set(taskId, note); else nodeWakings.delete(taskId);
}

/** The cloud's spend pace holds a card in the local queue: the sentence to show, keyed by card, written by the overflow round. */
const cloudPaceHolds = new Map<string, string>();

export function setCloudPaceHold(taskId: string, reason: string | null): void {
  if (reason) cloudPaceHolds.set(taskId, reason); else cloudPaceHolds.delete(taskId);
}

export function cloudPaceHoldOf(taskId: string): string | null {
  return cloudPaceHolds.get(taskId) ?? null;
}

/**
 * Every cloud account is refused this card's repository by the GitHub app: the repository and
 * the instant (ISO) the first refusal expires, when the cloud is a choice again. Keyed by card,
 * written by the overflow round, cleared when the card finds a seat or the refusal is gone.
 */
const cloudRefusalHolds = new Map<string, { repo: string; until: string }>();

export function setCloudRefusalHold(taskId: string, hold: { repo: string; until: string } | null): void {
  if (hold) cloudRefusalHolds.set(taskId, hold); else cloudRefusalHolds.delete(taskId);
}

export function cloudRefusalHoldOf(taskId: string): { repo: string; until: string } | null {
  return cloudRefusalHolds.get(taskId) ?? null;
}

export function nodeWakingOf(taskId: string): { node: string; nextAt: string } | null {
  return nodeWakings.get(taskId) ?? null;
}
