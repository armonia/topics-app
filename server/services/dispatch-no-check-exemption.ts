import { isCiEvidenceCheck, type ReviewCheck } from "../../shared/board";
import { CLI_AGENT_PEAK_GB, NATIVE_NO_LOCAL_CHECK_RESERVATION_GB } from "./dispatch-capacity";
import { HEAVY_QUEUE_ENV, runsRemotely } from "../lib/remote-check";

export const NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB = 2;

export function reservationForRuntime(isCliRuntime: boolean): number {
  return isCliRuntime ? CLI_AGENT_PEAK_GB : NATIVE_NO_LOCAL_CHECK_RESERVATION_GB;
}

/**
 * No check of the board runs on this machine: each is pull request CI evidence
 * or, with the remote queue set (`TOPICS_HEAVY_CHECK_QUEUE`), a heavy check
 * sent to the node. A node that falls through runs the check here only after
 * the round's memory wait (`remote-check.ts`, `localGate`), so the card's price
 * need not carry it.
 */
export function boardHasNoLocalChecks(
  checks: readonly ReviewCheck[],
  remoteTemplate: string = process.env[HEAVY_QUEUE_ENV] ?? "",
): boolean {
  return checks.every((c) => isCiEvidenceCheck(c) || runsRemotely(remoteTemplate, c.cmd));
}

export function canStartNoCheckExemption(input: {
  boardHasNoLocalChecks: boolean;
  heldGB: number | null;
  reservationGB: number;
}): boolean {
  const { heldGB, reservationGB } = input;
  return input.boardHasNoLocalChecks
    && heldGB !== null
    && Number.isFinite(heldGB)
    && Number.isFinite(reservationGB)
    && reservationGB > 0
    && heldGB >= NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB
    && heldGB - reservationGB >= NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB;
}

export class NoCheckExemptionLedger {
  private readonly reservations = new Map<string, number>();

  hasAny(): boolean {
    return this.reservations.size > 0;
  }

  reservationGB(): number {
    return [...this.reservations.values()].reduce((sum, value) => sum + value, 0);
  }

  reserve(taskId: string, reservationGB: number): boolean {
    if (this.hasAny()) return false;
    this.reservations.set(taskId, reservationGB);
    return true;
  }

  restore(taskId: string, reservationGB: number): boolean {
    return this.reserve(taskId, reservationGB);
  }

  release(taskId: string): boolean {
    return this.reservations.delete(taskId);
  }

  has(taskId: string): boolean {
    return this.reservations.has(taskId);
  }

  get(taskId: string): number | null {
    return this.reservations.get(taskId) ?? null;
  }

  taskIds(): string[] {
    return [...this.reservations.keys()];
  }

  untrackedCount(trackedTaskIds: ReadonlySet<string>): number {
    return [...this.reservations.keys()].filter((taskId) => !trackedTaskIds.has(taskId)).length;
  }
}
