/**
 * A FREEZE NEVER DEPENDS ON ITS FREEZER STAYING ALIVE. Each stopped tree gets a
 * small detached shell (`thaw-guard.sh`) that continues it when the owner dies,
 * or after the ten minute cap when the owner is too stuck to do it itself.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import GUARD_SCRIPT from "./thaw-guard.sh" with { type: "text" };
import { FREEZE_MAX_MS } from "../../shared/swap-freeze";

export interface GuardRef {
  pid: number;
  /** Its start (`startOf`). Empty when nobody could say it: the guard continues the pid all the same. */
  lstart: string;
}

/**
 * Which process a pid is, as `started_of` of `turn-host/src/chat_procs.rs` and the guard write
 * it: neither the clock nor a time zone moves it. Empty when nobody can say.
 */
export function startOf(pid: number): string {
  if (process.platform === "linux") {
    try {
      const ticks = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19];
      return ticks ? `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").split("-")[0]}.${ticks}` : "";
    } catch { return ""; /* gone */ }
  }
  const ps = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return ps.stdout.toString().trim().split(/\s+/).join("_");
}

export interface ThawGuard {
  /** Starts guarding a tree. Call before its first SIGSTOP. */
  watch(treeId: string, refs: readonly GuardRef[]): void;
  /** Adds processes to a watched tree, before they are stopped. */
  add(treeId: string, refs: readonly GuardRef[]): void;
  /** The tree was continued: its guard leaves. */
  drop(treeId: string): void;
}

export interface ThawGuardOptions {
  log: (line: string) => void;
  ownerPid?: number;
  maxSeconds?: number;
}

const lines = (refs: readonly GuardRef[]): string => refs.map((r) => `${r.pid} ${r.lstart}\n`).join("");
/** A dot never appears in a safe id, so `<id>.` names the records of one tree only. */
const safeId = (treeId: string): string => treeId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);

export function createThawGuard(dir: string, opts: ThawGuardOptions): ThawGuard {
  const owner = opts.ownerPid ?? process.pid;
  const max = opts.maxSeconds ?? FREEZE_MAX_MS / 1000;
  const records = new Map<string, string>();
  let serial = 0;
  const drop = (treeId: string): void => {
    records.delete(treeId);
    const prefix = `${safeId(treeId)}.`;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; /* nothing was ever guarded */ }
    for (const name of names) if (name.startsWith(prefix)) rmSync(join(dir, name), { force: true });
  };
  return {
    watch(treeId, refs) {
      if (process.platform === "win32") return;
      try {
        drop(treeId);
        mkdirSync(dir, { recursive: true });
        // A new file per freeze: a guard of an earlier one must not act on this.
        const record = join(dir, `${safeId(treeId)}.${owner}-${Date.now()}-${serial++}`);
        writeFileSync(record, lines(refs));
        records.set(treeId, record);
        Bun.spawn(["/bin/sh", "-c", GUARD_SCRIPT, "thaw-guard", record, String(owner), String(max)], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
          // Its own process group: a supervisor that kills the server's group spares it.
          detached: true,
        }).unref();
      } catch (err) {
        opts.log(`[freeze] no guard for ${treeId}: ${String(err)}`);
      }
    },
    add(treeId, refs) {
      const record = records.get(treeId);
      if (!record) return;
      try { appendFileSync(record, lines(refs)); } catch (err) { opts.log(`[freeze] guard record of ${treeId} not written: ${String(err)}`); }
    },
    drop,
  };
}
