/**
 * How the boot wires the primary lease to the role (tracks T22-T23 of
 * `openspec/changes/nodo-principale-a-mano`, MACHINE-26). Out of `core.ts` so
 * a test drives it with a fake bucket.
 *
 * With the lease configured it is created on EVERY server, chosen or not: the
 * role's choice can lag behind the lease. A server whose role file already
 * names the machine that started a take-over (it saw the in-progress object
 * and followed it) must still be able to resume when that take-over stalls;
 * gating the lease on "chosen at boot" would leave the fleet with no primary.
 * The lease itself decides who holds it, and `isPrimary()` stays "chosen AND
 * a valid lease": a server that resumes adopts the new epoch first.
 *
 * Without the lease configured `createLease` answers null and nothing here
 * runs: the boot behaves exactly as before the lease existed.
 */
import { join } from "node:path";
import type { PrimaryHoldStatus } from "../../shared/primary-hold";
import { releaseBootHoldForLease, startLeaseBootHold } from "./primary-boot-hold";
import type { PrimaryLease, PrimaryLeaseDeps } from "./primary-lease";
import { isProcessAlive, LEASE_HOLDER_FILE, predecessorNonce, recordLeaseHolder } from "./primary-lease-instance";
import type { PrimaryRole } from "../../scripts/lib/db/primary-role";
import { primaryAcquired } from "./resume-gate";

/** What the wiring hands to the lease it asks for. */
export type LeaseHooks = Required<Pick<PrimaryLeaseDeps, "onAlarm" | "onAcquired" | "onRetired">> & Pick<PrimaryLeaseDeps, "predecessorNonce">;

export interface PrimaryLeaseWiringDeps {
  role: PrimaryRole;
  /** This machine's id, the one the lease object names. */
  machineId: string;
  /** Where the holder file lives, next to the role's state file. */
  appDataDir: string;
  /** Builds the lease from the settings; null when the lease is not configured. */
  createLease: (hooks: LeaseHooks) => PrimaryLease | null;
  onHoldChange: (hold: PrimaryHoldStatus) => void;
  log?: (line: string) => void;
  alive?: (pid: number) => boolean;
  /** Called once the lease is held and the boot wait released; defaults to starting the waiting wakes and an early resume sweep. */
  onPrimary?: () => void;
}

export function wirePrimaryLease(deps: PrimaryLeaseWiringDeps): PrimaryLease | null {
  const log = deps.log ?? ((line: string) => console.log(line));
  const chosenAtBoot = deps.role.isPrimary();
  const holderFile = join(deps.appDataDir, LEASE_HOLDER_FILE);
  let lease: PrimaryLease | null = null;
  lease = deps.createLease({
    predecessorNonce: predecessorNonce(holderFile, deps.alive ?? isProcessAlive),
    onAlarm: (alarm) => log(`[primary-lease] ${alarm.message}`),
    onAcquired: (epoch) => {
      if (lease) recordLeaseHolder(holderFile, lease.nonce, process.pid, log);
      deps.role.followLease({ epoch, machineId: deps.machineId });
      releaseBootHoldForLease();
      // The cut turns and the chat wakes waited for the lease (MACHINE-27): now, not at the next five-minute tick.
      (deps.onPrimary ?? primaryAcquired)();
    },
    onRetired: (by) => deps.role.followLease({ epoch: by.epoch, machineId: by.machineId }),
  });
  if (!lease) return null;
  const held = lease;
  deps.role.attachLease(held);
  if (chosenAtBoot) {
    // Only the chosen primary shows the wait: a secondary is not about to write anything.
    startLeaseBootHold({ role: deps.role, onChange: deps.onHoldChange, onReleasedByHand: () => held.writeAnyway() });
    log("[primary] waiting for the lease on the store before writing (the banner, POST /api/machines/primary-hold/release or bun run primary release end the wait by hand)");
  } else {
    log("[primary] the lease is configured and this server is not the chosen primary: it follows the lease, and resumes only a stalled transfer of its own");
  }
  held.start();
  return held;
}
