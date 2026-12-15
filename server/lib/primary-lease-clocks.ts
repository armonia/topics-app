/**
 * The two local clocks the primary lease counts its elapsed time on (track T22
 * of `openspec/changes/nodo-principale-a-mano`, MACHINE-26).
 *
 * No machine ever compares its time of day with another one's: each one only
 * measures how much time went by on itself since a mark it took. That elapsed
 * time is the larger of two local readings:
 *
 * - a clock that keeps counting while the system sleeps: `CLOCK_BOOTTIME` on
 *   Linux (libuv's `CLOCK_MONOTONIC`, behind `performance.now()`, stops during a
 *   suspend, so it is read here through `bun:ffi` `clock_gettime`), and
 *   `mach_continuous_time` on macOS (the clock libuv itself uses there);
 * - the system clock (`Date.now()`).
 *
 * A Windows machine never holds the lease nor claims it: there is no clock for
 * it, and a lease built without clocks is never valid.
 */

/** `clock_gettime` id of the clock that counts suspend on Linux (`<linux/time.h>`); CLOCK_MONOTONIC (1) does not. */
export const CLOCK_BOOTTIME = 7;

/** What the lease reads: milliseconds from an arbitrary origin, local to this machine. */
export interface ElapsedClocks {
  /** Counts suspend and sleep. */
  suspendAwareMs(): number;
  /** The system clock. It may jump; the lease only uses it as a second opinion. */
  wallMs(): number;
}

/** The kernel calls behind the clocks, injectable so a test can model a suspend. */
export interface ClockKernel {
  /** Linux `clock_gettime(id)`, in nanoseconds. */
  clockGettimeNs?: (clockId: number) => number;
  /** macOS `mach_continuous_time()` in ticks, and the tick length in nanoseconds. */
  machContinuousTicks?: () => number;
  machNsPerTick?: number;
}

/**
 * The clocks for a platform, or null where there is none that counts a suspend
 * (Windows, or a kernel call that could not be loaded): the lease is then never valid.
 */
export function clocksFor(platform: NodeJS.Platform, kernel: ClockKernel, wallMs: () => number = Date.now): ElapsedClocks | null {
  if (platform === "linux" && kernel.clockGettimeNs) {
    const read = kernel.clockGettimeNs;
    return { suspendAwareMs: () => read(CLOCK_BOOTTIME) / 1e6, wallMs };
  }
  if (platform === "darwin" && kernel.machContinuousTicks && kernel.machNsPerTick) {
    const ticks = kernel.machContinuousTicks;
    const nsPerTick = kernel.machNsPerTick;
    return { suspendAwareMs: () => (ticks() * nsPerTick) / 1e6, wallMs };
  }
  return null;
}

/** The real kernel of this machine through `bun:ffi`; empty when the library or the symbol is missing. */
export function loadClockKernel(platform: NodeJS.Platform = process.platform): ClockKernel {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads an empty kernel instead of failing the module load
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    if (platform === "linux") {
      for (const name of ["libc.so.6", "libc.so"]) {
        try {
          const lib = dlopen(name, { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
          // struct timespec on 64-bit Linux: two 64-bit fields, seconds then nanoseconds.
          const spec = new BigInt64Array(2);
          const at = ptr(spec);
          return {
            clockGettimeNs: (clockId) => {
              if (lib.symbols.clock_gettime(clockId, at) !== 0) throw new Error(`clock_gettime(${clockId}) failed`);
              return Number(spec[0]!) * 1e9 + Number(spec[1]!);
            },
          };
        } catch { /* try the next name */ }
      }
      return {};
    }
    if (platform === "darwin") {
      const lib = dlopen("/usr/lib/libSystem.dylib", {
        mach_continuous_time: { args: [], returns: FFIType.u64 },
        mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
      });
      const tickRatio = new Uint32Array(2);
      if (lib.symbols.mach_timebase_info(ptr(tickRatio)) !== 0 || !tickRatio[1]) return {};
      return {
        machContinuousTicks: () => Number(lib.symbols.mach_continuous_time()),
        machNsPerTick: tickRatio[0]! / tickRatio[1]!,
      };
    }
  } catch { /* no FFI: no clock */ }
  return {};
}

/** The clocks of this machine, or null (Windows, or no FFI). */
export function systemClocks(platform: NodeJS.Platform = process.platform): ElapsedClocks | null {
  return clocksFor(platform, loadClockKernel(platform));
}
