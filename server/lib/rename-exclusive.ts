/**
 * Three things only the kernel can do in one step, which Node does not expose:
 * rename onto a name only if it is free, exchange two names, clone a file with all
 * it carries.
 *
 * `rename` replaces what is there, and any check before it leaves a moment in
 * which another program can save a file under that name.
 */
type OnTwo = (from: Uint8Array, to: Uint8Array) => number;
interface Kernel { rename?: OnTwo; exchange?: OnTwo; clone?: OnTwo }

/** `AT_FDCWD`: paths are read as `rename` reads them. */
const FROM_HERE = -100;
/** `RENAME_NOREPLACE` of Linux and `RENAME_EXCL` of macOS. */
const REFUSE_TAKEN = { linux: 1, darwin: 0x4 } as const;
/** `RENAME_SWAP` of macOS. */
const SWAP = 0x2;
/** `CLONE_NOFOLLOW` and `CLONE_ACL`: without the second the clone loses who may read it. */
const CLONE_ALL = 0x1 | 0x4;

function loadKernel(platform: NodeJS.Platform): Kernel {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it falls back instead of failing the module load
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    if (platform === "darwin") {
      const onTwo = { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } as const;
      const { symbols } = dlopen("/usr/lib/libSystem.dylib", { renamex_np: onTwo, clonefile: onTwo });
      return {
        rename: (from, to) => symbols.renamex_np(ptr(from), ptr(to), REFUSE_TAKEN.darwin),
        exchange: (from, to) => symbols.renamex_np(ptr(from), ptr(to), SWAP),
        clone: (from, to) => symbols.clonefile(ptr(from), ptr(to), CLONE_ALL),
      };
    }
    if (platform === "linux") {
      const { symbols } = dlopen("libc.so.6", { renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      return { rename: (from, to) => symbols.renameat2(FROM_HERE, ptr(from), FROM_HERE, ptr(to), REFUSE_TAKEN.linux) };
    }
  } catch { /* an older system: the caller has another way */ }
  return {};
}

let loaded: Kernel | undefined;

function done(what: keyof Kernel, from: string, to: string): boolean {
  loaded ??= loadKernel(process.platform);
  return loaded[what]?.(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`)) === 0;
}

/** True when it was renamed. False when the name is taken, or this system or disk cannot do it: the caller finds out which. */
export const renameExclusive = (from: string, to: string): boolean => done("rename", from, to);

/** Two files change places. False when this system or disk cannot: neither has moved. */
export const exchangeNames = (one: string, other: string): boolean => done("exchange", one, other);

/** A copy with the tags, the permissions and the dates of the file. False where a disk has no clones, or the name is taken. */
export const cloneFile = (from: string, to: string): boolean => done("clone", from, to);
