/**
 * Renames only onto a free name, in one step of the kernel.
 *
 * `rename` replaces what is there, and any check before it leaves a moment in
 * which another program can save a file under that name. macOS and Linux have a
 * call that refuses a taken name by itself; Node does not expose it.
 */
type Rename = (from: Uint8Array, to: Uint8Array) => number;

const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;
const RENAME_EXCL = 0x4;

function loadRename(platform: NodeJS.Platform): Rename | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it falls back instead of failing the module load
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    if (platform === "darwin") {
      const { symbols } = dlopen("/usr/lib/libSystem.dylib", { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      return (from, to) => symbols.renamex_np(ptr(from), ptr(to), RENAME_EXCL);
    }
    if (platform === "linux") {
      const { symbols } = dlopen("libc.so.6", { renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      return (from, to) => symbols.renameat2(AT_FDCWD, ptr(from), AT_FDCWD, ptr(to), RENAME_NOREPLACE);
    }
  } catch { /* an older system: the caller has another way */ }
  return null;
}

let loaded: Rename | null | undefined;

/** True when it was renamed. False when the name is taken, or this system or disk cannot do it: the caller finds out which. */
export function renameExclusive(from: string, to: string): boolean {
  loaded ??= loadRename(process.platform);
  return loaded !== null && loaded(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`)) === 0;
}
