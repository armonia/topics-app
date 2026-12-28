/**
 * What the disk says a tree owns, for the tests of the worktree birth.
 * `du` and `stat` cannot tell a clone from a file written anew.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The bytes of a file that no other file shares (APFS `ATTR_CMNEXT_PRIVATESIZE`):
 * 0 for an untouched clone, its whole allocation for a file written anew.
 */
export function privateSizeMeter(): (path: string) => number {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    getattrlist: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
  });
  // struct attrlist: bitmapcount 5, then five groups; the private size is in the last (forkattr).
  const wanted = new Uint8Array(24);
  const view = new DataView(wanted.buffer);
  view.setUint16(0, 5, true);
  view.setUint32(20, 0x00000008, true); // ATTR_CMNEXT_PRIVATESIZE
  const options = 0x01 | 0x20; // FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED
  const answer = new Uint8Array(12); // u32 length, then off_t
  return (path) => {
    const name = Buffer.from(`${path}\0`);
    if (symbols.getattrlist(ptr(name), ptr(wanted), ptr(answer), answer.length, options) !== 0) throw new Error(`getattrlist failed: ${path}`);
    const out = new DataView(answer.buffer);
    if (out.getUint32(0, true) !== answer.length) throw new Error(`no private size for ${path}`);
    return Number(out.getBigInt64(4, true));
  };
}

/** Every regular file under `dir`. */
export function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

/** `btrfs filesystem du` of `dir`: the bytes it owns alone, or null when `dir` is not on btrfs. */
function exclusiveBytes(dir: string): number | null {
  try {
    const res = Bun.spawnSync(["btrfs", "filesystem", "du", "-s", "--raw", dir]);
    if (res.exitCode !== 0) return null;
    // "Total  Exclusive  Set shared  Filename", one line per argument.
    const bytes = Number(res.stdout.toString().trim().split("\n").pop()!.trim().split(/\s+/)[1]);
    return Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/** Bytes a tree owns alone, on APFS and btrfs; null where this machine cannot tell. */
export function ownedMeter(probeDir: string): ((dirs: string[]) => number) | null {
  if (process.platform === "darwin") {
    const owned = privateSizeMeter();
    return (dirs) => dirs.flatMap(filesUnder).reduce((sum, file) => sum + owned(file), 0);
  }
  if (exclusiveBytes(probeDir) === null) return null;
  return (dirs) => dirs.reduce((sum, dir) => sum + exclusiveBytes(dir)!, 0);
}
