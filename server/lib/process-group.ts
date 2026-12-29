/**
 * The process group of a live pid. The fleet's table has no group column, and a
 * brake needs it: a stop reaches the whole group a command leads, members
 * reparented to init included.
 */
const getpgid: (pid: number) => number = (() => {
  if (process.platform !== "darwin" && process.platform !== "linux") return () => -1;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads none
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.dylib" : "libc.so.6", {
      getpgid: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    return (pid: number): number => lib.symbols.getpgid(pid);
  } catch {
    return () => -1;
  }
})();

/** Undefined when the process is gone or the platform has no groups. */
export function groupOf(pid: number): number | undefined {
  // 0 would ask for the caller's own group.
  if (pid <= 0) return undefined;
  const group = getpgid(pid);
  return group > 0 ? group : undefined;
}
