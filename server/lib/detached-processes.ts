/**
 * PROCESSES A SESSION LEFT DETACHED (`nohup`, `&`, `setsid`) stay on its account.
 *
 * Once their parent exits they hang off pid 1, so the parent chain the
 * attribution walks no longer leads anywhere. Two things still name the owner:
 *  - `TOPICS_SESSION_KEY`, which every command and CLI of a chat is started
 *    with and every child inherits, `setsid` included;
 *  - what an earlier reading saw: a pid already billed to a session, still
 *    running the same command (where the environment cannot be read: macOS
 *    hides it for system binaries).
 */
import { readFile } from "node:fs/promises";
import { captureWithDeadline } from "./bounded-capture";

export interface OrphanRow { pid: number; ppid: number; command: string }
export interface DetachedHead { pid: number; owner: string }

const SESSION_VAR = /(?:^|[\s\0])TOPICS_SESSION_KEY=([^\s\0]+)/;

/** `pid -> session key` for the processes whose environment names one. */
export async function readSessionKeys(pids: readonly number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;
  if (platform === "linux") {
    await Promise.all(pids.map(async (pid) => {
      try {
        const key = SESSION_VAR.exec(await readFile(`/proc/${pid}/environ`, "utf8"))?.[1];
        if (key) out.set(pid, key);
      } catch { /* gone, or another user's */ }
    }));
  } else if (platform === "darwin") {
    // `-E` appends the environment to the command of our own user's processes.
    const capture = await captureWithDeadline(["/bin/ps", "-E", "-ww", "-o", "pid=,command=", "-p", pids.join(",")], 4_000);
    for (const line of capture?.text.split("\n") ?? []) {
      const pid = Number(/^\s*(\d+)/.exec(line)?.[1]);
      const key = SESSION_VAR.exec(line)?.[1];
      if (pid && key) out.set(pid, key);
    }
  }
  return out;
}

export interface DetachedTracker {
  /** The orphaned processes that belong to a session: `owner` is a session key or a unit already billed. */
  heads(rows: readonly OrphanRow[]): Promise<DetachedHead[]>;
  /** Records who each process was billed to in the reading just made. */
  remember(rows: readonly OrphanRow[], units: Iterable<{ unit: string; ownPids: number[] }>): void;
}

export function createDetachedTracker(read: (pids: number[]) => Promise<Map<number, string>> = readSessionKeys): DetachedTracker {
  /** pid -> the command it ran when last judged: a recycled pid runs another one. */
  const owned = new Map<number, { command: string; owner: string }>();
  const unmarked = new Map<number, string>();
  return {
    async heads(rows) {
      const orphans = rows.filter((r) => r.ppid <= 1);
      const unknown = orphans.filter((r) => owned.get(r.pid)?.command !== r.command && unmarked.get(r.pid) !== r.command);
      const found = unknown.length ? await read(unknown.map((r) => r.pid)) : new Map<number, string>();
      for (const r of unknown) {
        const key = found.get(r.pid);
        if (key) owned.set(r.pid, { command: r.command, owner: key });
        else unmarked.set(r.pid, r.command);
      }
      return orphans.flatMap((r) => {
        const o = owned.get(r.pid);
        return o && o.command === r.command ? [{ pid: r.pid, owner: o.owner }] : [];
      });
    },
    remember(rows, units) {
      const command = new Map(rows.map((r) => [r.pid, r.command]));
      for (const u of units) for (const pid of u.ownPids) {
        const c = command.get(pid);
        if (c !== undefined) owned.set(pid, { command: c, owner: u.unit });
      }
      for (const map of [owned, unmarked]) for (const pid of map.keys()) if (!command.has(pid)) map.delete(pid);
    },
  };
}
