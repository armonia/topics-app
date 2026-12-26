/**
 * What the cloud's pace keeps across restarts (`cloud-pace.ts`): the last measured cost of a
 * session, and the sessions that ended lately, whose burn still shows in the quota history.
 * Without a file it remembers nothing.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Longer than the window the burn is measured over (`PACE_WINDOW_HOURS`). */
const ENDED_KEPT_MS = 6 * 3_600_000;

export interface EndedSession { startedAt: number; endedAt: number }
interface Memory { sessionCost: number | null; ended: (EndedSession & { account: string })[] }

let file: string | null = null;

export function setCloudPaceMemory(path: string | null): void {
  file = path;
}

function read(): Memory {
  const empty: Memory = { sessionCost: null, ended: [] };
  if (!file || !existsSync(file)) return empty;
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as Partial<Memory>;
    return { sessionCost: typeof kept.sessionCost === "number" ? kept.sessionCost : null, ended: Array.isArray(kept.ended) ? kept.ended : [] };
  } catch { return empty; }
}

/** A memory that cannot be written must not stop a session from closing or the brake from answering. */
function write(memory: Memory): void {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(memory));
    renameSync(`${file}.tmp`, file);
  } catch (err) { console.warn("[cloud-pace] memory not written", err); }
}

export const rememberedSessionCost = (): number | null => read().sessionCost;

export function rememberSessionCost(cost: number): void {
  const memory = read();
  if (memory.sessionCost !== cost) write({ ...memory, sessionCost: cost });
}

export function recordEndedSession(account: string, startedAt: number, endedAt: number = Date.now()): void {
  const memory = read();
  write({ ...memory, ended: [...memory.ended.filter((e) => endedAt - e.endedAt < ENDED_KEPT_MS), { account, startedAt, endedAt }] });
}

export const endedSessionsOf = (account: string): EndedSession[] =>
  read().ended.filter((e) => e.account === account).map(({ startedAt, endedAt }) => ({ startedAt, endedAt }));
