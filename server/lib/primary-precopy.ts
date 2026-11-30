/**
 * Files copied ahead of a switch, with the primary unchanged. Same layout as the
 * staging folder (bundle name below it), but it survives `discardIncoming`: the
 * receiver only reads these files until a commit adopts the ones whose size and
 * hash match the manifest. Nothing here is ever restored by itself.
 *
 * Only the leaf helpers live here: this module must not import `primary-switch`
 * (the hashing and the commit logic stay there), or the two would form a cycle.
 */
import { copyFileSync, linkSync, lstatSync } from "node:fs";
import { join } from "node:path";

export const PRECOPY_DIR = "primary-precopy";

export function precopyPath(stateDir: string, name: string): string {
  return join(stateDir, PRECOPY_DIR, ...name.split("/"));
}

/** True for a regular file (never a link) of exactly `size` bytes. */
export function isRegularFileOfSize(path: string, size: number): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && st.size === size;
  } catch {
    return false;
  }
}

/** A hard link when the volume allows it (no extra space), else a copy. */
export function linkOrCopy(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}
