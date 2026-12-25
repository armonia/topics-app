/** The cloud sessions this server started, on disk: what a restart reads them back from. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** `delivered`: the session is over and was reported; kept so a restart can report it again (`settle`). */
export interface PersistedRun { taskId: string; originUrl: string; branch: string; account?: string; startedAt?: number; delivered?: boolean }

export function createRunStore(statePath: string | undefined) {
  function load(): Record<string, PersistedRun> {
    if (!statePath || !existsSync(statePath)) return {};
    try { return JSON.parse(readFileSync(statePath, "utf8")) as Record<string, PersistedRun>; }
    catch { return {}; }
  }
  function save(all: Record<string, PersistedRun>) {
    if (!statePath) return;
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2));
    renameSync(tmp, statePath);
  }
  function persist(sid: string, run: PersistedRun) { save({ ...load(), [sid]: run }); }
  return {
    load,
    persist,
    forget(sid: string) {
      const all = load();
      if (sid in all) { delete all[sid]; save(all); }
    },
    /**
     * A finished session stays readable until the board cancels it: a restart between this report and the
     * delivery written on the card reads it again, instead of an unknown run answered «working» for ever.
     */
    settle(sid: string) {
      const p = load()[sid];
      if (p) persist(sid, { ...p, delivered: true });
    },
  };
}
