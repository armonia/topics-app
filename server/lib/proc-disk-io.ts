/**
 * BYTES READ AND WRITTEN ON DISK BY ONE PROCESS, cumulative since it started.
 *
 * The live weight of a card (`card-live-weight.ts`) reports disk I/O next to
 * memory and CPU. It must not cost more than the work it measures, so it never
 * forks: on macOS it is one `proc_pid_rusage(RUSAGE_INFO_V2)` call per pid (the
 * same FFI call `fleet-usage.ts` already makes for the footprint), on Linux one
 * read of `/proc/<pid>/io`. Windows and a runtime without FFI read `null`:
 * NOT MEASURED, never zero.
 *
 * `rusage_info_v2` layout (sys/resource.h): 16 bytes of uuid, then uint64
 * fields. `ri_diskio_bytesread` is the 17th uint64 (offset 16 + 16*8 = 144),
 * `ri_diskio_byteswritten` the 18th (152). The CPU time lives in the same
 * struct, but the card meter takes CPU from the shared `ps` table instead, so
 * the two figures describe the same instant as the memory one.
 */
import { readFileSync } from "node:fs";

export interface DiskIoBytes {
  readBytes: number;
  writeBytes: number;
}

const isWindows = process.platform === "win32";

function linuxReader(): (pid: number) => DiskIoBytes | null {
  return (pid: number) => {
    try {
      const text = readFileSync(`/proc/${pid}/io`, "utf8");
      return parseProcIo(text);
    } catch { return null; }
  };
}

/** Parses the `read_bytes:` / `write_bytes:` lines of `/proc/<pid>/io` (the bytes that reached the block layer). */
export function parseProcIo(text: string): DiskIoBytes | null {
  const read = /^read_bytes:\s*(\d+)/m.exec(text);
  const write = /^write_bytes:\s*(\d+)/m.exec(text);
  if (!read || !write) return null;
  return { readBytes: Number(read[1]), writeBytes: Number(write[1]) };
}

function darwinReader(): (pid: number) => DiskIoBytes | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null instead of failing the module load
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    const buf = new BigUint64Array(64);
    const view = new DataView(buf.buffer);
    return (pid: number) => {
      try {
        if (lib.symbols.proc_pid_rusage(pid, 2, buf) !== 0) return null;
        return { readBytes: Number(view.getBigUint64(144, true)), writeBytes: Number(view.getBigUint64(152, true)) };
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
}

/** Cumulative disk bytes of `pid`, or null when the platform cannot say or the pid is gone. */
export const procDiskIo: (pid: number) => DiskIoBytes | null = isWindows
  ? () => null
  : process.platform === "linux" ? linuxReader()
  : process.platform === "darwin" ? darwinReader()
  : () => null;
