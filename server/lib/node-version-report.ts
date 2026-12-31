/**
 * The body of `GET /api/version`: the capability and resource report a node
 * answers its primary on every heartbeat probe (`node-client.readVersion`).
 *
 * `freeDiskGb` is the free space of the volume the node's worktrees are born on
 * (the fullest one when its roots span several), not of the home: the primary
 * closes a node to new cards on this figure (`effectiveSlots`), and every card
 * it sends opens a worktree on THAT volume.
 */
import { fullestWorktreeVolume, type StatFs } from "../../scripts/lib/git/worktree-disk";
import { statfsSync } from "node:fs";

export interface NodeVersionReport {
  version: string;
  worktreeStandard: 1;
  hostname: string;
  freeMemoryMb?: number;
  freeDiskGb?: number;
  cpuBusyPercent?: number;
  resourceReport: 1;
}

export function buildNodeVersionReport(input: {
  version: string;
  hostname: string;
  freeMemoryMb: number | null;
  cpuBusyPercent: number | null;
  /** The node's worktree roots (`worktreeDiskRoots`), from its own configuration. */
  diskRoots: readonly string[];
  stat?: StatFs;
}): NodeVersionReport {
  const disk = fullestWorktreeVolume(input.diskRoots, input.stat ?? statfsSync);
  return {
    version: input.version,
    worktreeStandard: 1,
    hostname: input.hostname,
    // Left out when the platform has no reliable figure: the primary then keeps the declared seats.
    ...(input.freeMemoryMb !== null ? { freeMemoryMb: input.freeMemoryMb } : {}),
    ...(disk !== null ? { freeDiskGb: Math.round(disk.freeGb * 10) / 10 } : {}),
    // CPU busy %: the primary stops sending cards to a node over its CPU threshold (MACHINE-35).
    ...(input.cpuBusyPercent !== null ? { cpuBusyPercent: input.cpuBusyPercent } : {}),
    // Declares this daemon reports RAM and CPU, so the primary fails closed without them.
    resourceReport: 1,
  };
}
