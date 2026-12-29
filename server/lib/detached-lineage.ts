/**
 * WHAT A CHAT LEFT RUNNING STAYS ON ITS ACCOUNT.
 *
 * A process started with `nohup`, `&` or `setsid` is reparented to init the
 * moment its shell ends, and from then on no walk of the process tree finds the
 * chat that started it. Two things still name it:
 *  - memory: it was seen under the chat's process in an earlier reading;
 *  - its environment: `TOPICS_SESSION_KEY`, which the agent's CLI and commands
 *    carry and every child inherits.
 * The second covers a process born and detached between two readings, and a
 * server restart, which empties the first.
 *
 * The limit on macOS: with System Integrity Protection the environment of a
 * system binary (`/bin/sleep`, `/bin/bash`) is not readable, so such a process
 * stays on its chat only if an earlier reading saw it under the chat.
 */
import { readFileSync } from "node:fs";

export interface LineageRow { pid: number; ppid: number; command: string }
export interface LineageHead { sessionKey: string; pid: number }

export interface DetachedLineage {
  /**
   * The processes of each chat that are no longer under one of its live heads.
   * Call with every process-table reading.
   * `roots` are the pids of Topics itself (the server, its bridges): every chat uses them, so none
   * is ever remembered as one chat's, whatever head or environment names it.
   */
  observe(rows: readonly LineageRow[], heads: readonly LineageHead[], roots: readonly number[]): Map<string, number[]>;
}

const MARKER = "TOPICS_SESSION_KEY=";

/** The marker in a NUL-separated environment block, or null. */
export function sessionKeyInEnv(block: string): string | null {
  for (const entry of block.split("\0")) {
    if (entry.startsWith(MARKER)) return entry.slice(MARKER.length) || null;
  }
  return null;
}

/** Who started a process, when it was Topics: an agent's chat, or a delivery check. */
export type TopicsOrigin = "agent" | "check";

/** The env variable every check run of the server carries (`services/review-checks.ts`). */
export const CHECK_RUN_ENV = "TOPICS_CHECK_RUN";

export function originInEnv(block: string): TopicsOrigin | null {
  if (block.split("\0").some((entry) => entry.startsWith(`${CHECK_RUN_ENV}=`))) return "check";
  return sessionKeyInEnv(block) ? "agent" : null;
}

/** The environment block of a live process of ours: `/proc` on Linux, `KERN_PROCARGS2` on macOS, null elsewhere. */
const readEnvBlock: (pid: number) => string | null = (() => {
  if (process.platform === "linux") {
    return (pid: number): string | null => {
      try { return readFileSync(`/proc/${pid}/environ`, "utf8"); } catch { return null; }
    };
  }
  if (process.platform !== "darwin") return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    });
    const MIB_KERNEL = 1, KERN_PROCARGS2 = 49;
    const buffer = new Uint8Array(256 * 1024);
    return (pid: number): string | null => {
      try {
        const mib = new Int32Array([MIB_KERNEL, KERN_PROCARGS2, pid]);
        const size = new BigUint64Array([BigInt(buffer.length)]);
        if (lib.symbols.sysctl(ptr(mib), 3, ptr(buffer), ptr(size), null, 0n) !== 0) return null;
        // argc, executable path, argv and environment: all NUL separated, and only the environment has the marker.
        return new TextDecoder().decode(buffer.subarray(4, Number(size[0])));
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();

/** `TOPICS_SESSION_KEY` of a live process of ours, or null. */
export const readEnvSessionKey = (pid: number): string | null => sessionKeyInEnv(readEnvBlock(pid) ?? "");

/** Who started a live process, as far as its own environment says. */
export const readEnvOrigin = (pid: number): TopicsOrigin | null => originInEnv(readEnvBlock(pid) ?? "");

export function createDetachedLineage(readEnv: (pid: number) => string | null = readEnvSessionKey): DetachedLineage {
  /** Whose each live pid is. The command guards against a recycled pid. */
  const owner = new Map<number, { sessionKey: string; command: string }>();
  /** Orphans already asked for their environment and found without the marker. */
  const unmarked = new Map<number, string>();

  return {
    observe(rows, heads, roots) {
      const shared = new Set(roots);
      const byPid = new Map(rows.map((r) => [r.pid, r]));
      const children = new Map<number, number[]>();
      for (const r of rows) {
        const kids = children.get(r.ppid);
        if (kids) kids.push(r.pid); else children.set(r.ppid, [r.pid]);
      }
      for (const [pid, o] of owner) if (shared.has(pid) || byPid.get(pid)?.command !== o.command) owner.delete(pid);
      for (const [pid, command] of unmarked) if (byPid.get(pid)?.command !== command) unmarked.delete(pid);

      const underHead = new Set<number>();
      const walk = (root: number, visit: (row: LineageRow) => void) => {
        const stack = [root];
        const done = new Set<number>();
        while (stack.length) {
          const pid = stack.pop()!;
          if (done.has(pid) || shared.has(pid)) continue;
          done.add(pid);
          const row = byPid.get(pid);
          if (!row) continue;
          visit(row);
          for (const c of children.get(pid) ?? []) stack.push(c);
        }
      };
      for (const head of heads) {
        walk(head.pid, (row) => {
          underHead.add(row.pid);
          owner.set(row.pid, { sessionKey: head.sessionKey, command: row.command });
        });
      }

      // Orphans with no memory of them: ask their environment, once each.
      for (const row of rows) {
        if (row.ppid !== 1 || shared.has(row.pid) || underHead.has(row.pid) || owner.has(row.pid) || unmarked.has(row.pid)) continue;
        const sessionKey = readEnv(row.pid);
        if (sessionKey) walk(row.pid, (r) => { if (!underHead.has(r.pid)) owner.set(r.pid, { sessionKey, command: r.command }); });
        else unmarked.set(row.pid, row.command);
      }
      // Whatever a remembered process starts from now on is the same chat's.
      for (const [pid, o] of [...owner]) {
        if (underHead.has(pid)) continue;
        walk(pid, (r) => { if (!underHead.has(r.pid) && !owner.has(r.pid)) owner.set(r.pid, { sessionKey: o.sessionKey, command: r.command }); });
      }

      const out = new Map<string, number[]>();
      for (const [pid, o] of owner) {
        if (underHead.has(pid)) continue;
        const list = out.get(o.sessionKey);
        if (list) list.push(pid); else out.set(o.sessionKey, [pid]);
      }
      return out;
    },
  };
}
