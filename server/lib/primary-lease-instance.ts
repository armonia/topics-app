/**
 * Which process of this machine holds the primary lease (track T23 of
 * `openspec/changes/nodo-principale-a-mano`, MACHINE-26).
 *
 * Two processes of one machine share its machine id: a copy of the DB carries
 * the machine row, so a test server started on a copy looks like the same
 * machine. The lease object therefore names the process too, with a nonce
 * minted once per process, and "this object is mine" is machine AND nonce.
 *
 * A restart is a new process with a new nonce, and it must take its own lease
 * back at once instead of waiting a whole window like a stranger. The holder
 * leaves its nonce and pid in a file of its own data folder; the next process
 * of the SAME folder treats that nonce as its own only once that pid is gone.
 * A second server on a copy has another folder, so another file, and stays a
 * stranger. A pid that was reused by an unrelated process (after a reboot, say)
 * makes the next process take the object for a stranger's: it retires instead
 * of resuming, and stays retired until a person ends it (`bun run primary
 * claim`, or "write anyway" from the banner). Never less careful, only less
 * automatic; telling a reused pid apart is left to a later track.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";

/** This process, for its whole life. */
export const PROCESS_NONCE = randomUUID();

/** Next to `primary-state.json`: the nonce and pid of the last process of this folder that held the lease. */
export const LEASE_HOLDER_FILE = "primary-lease-holder.json";

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists and belongs to somebody else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The nonce the previous process of this folder held, only once that process is gone; null otherwise. */
export function predecessorNonce(file: string, alive: (pid: number) => boolean = isProcessAlive, selfPid = process.pid): string | null {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf-8")) as { nonce?: unknown; pid?: unknown } | null;
    if (!raw || typeof raw.nonce !== "string" || !raw.nonce || !Number.isInteger(raw.pid)) return null;
    const pid = raw.pid as number;
    if (pid !== selfPid && alive(pid)) return null;
    return raw.nonce;
  } catch {
    return null;
  }
}

/** Best effort: a full disk costs the next restart a wait, never this process its lease. */
export function recordLeaseHolder(file: string, nonce: string, pid = process.pid, log: (line: string) => void = console.warn): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify({ nonce, pid }));
  } catch (err) {
    log(`[primary-lease] could not write ${LEASE_HOLDER_FILE}: the next restart waits like a stranger (${err instanceof Error ? err.message : String(err)})`);
  }
}
