/**
 * The processes a chat's commands leave running (`native/turn-host/src/chat_procs.rs`).
 *
 * Each command carries a mark in its environment; when it ends, whatever still
 * carries the mark was started by it, however far it detached. A process is
 * named by pid AND start mark, so a reused pid is never mistaken for it. The
 * signal guard lets the chat (or its parent) stop them in a later command, and
 * archiving the chat stops them unless they were declared with `TOPICS_KEEP=1`.
 * Unix only.
 */
import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { getDatabase, isDatabaseOpen } from "../db";

const MARK_ENV = "TOPICS_PROC_CALL";
const KEEP_ENV = "TOPICS_KEEP";
const STOP_GRACE_MS = 3_000;

export interface ChatProcess {
  pid: number;
  started: string;
  keep: boolean;
}

const linux = process.platform === "linux";
const ps = (args: string[]): string => {
  try {
    return execFileSync("ps", args, { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 32 * 1024 * 1024 });
  } catch {
    return "";
  }
};

/** Parent and start mark of a live process; a zombie is not one. */
function stat(pid: number): { parent: number; started: string } | null {
  if (process.platform === "win32") return null;
  if (!linux) {
    const [parent, state, ...started] = ps(["-o", "ppid=,stat=,lstart=", "-p", String(pid)]).trim().split(/\s+/);
    if (!state || state.startsWith("Z") || started.length === 0) return null;
    return { parent: Number(parent), started: started.join("_") };
  }
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(") ") + 2).split(" ");
    if (fields[0] === "Z") return null;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().split("-")[0];
    return { parent: Number(fields[1]), started: `${boot}.${fields[19]}` };
  } catch {
    return null;
  }
}

export const startedOf = (pid: number): string | null => stat(pid)?.started ?? null;

/** `pid` and every process above it. */
function lineage(pid: number): Set<number> {
  const chain = new Set<number>();
  for (let next = pid; next > 1 && !chain.has(next); next = stat(next)?.parent ?? 0) chain.add(next);
  return chain;
}

/** Every live process whose environment carries `mark`. */
function scan(mark: string): ChatProcess[] {
  const found: ChatProcess[] = [];
  const add = (pid: number, keep: boolean) => {
    const started = startedOf(pid);
    if (started) found.push({ pid, started, keep });
  };
  if (linux) {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let environ: string[];
      // Another user's environment is not readable: it is not ours anyway.
      try { environ = readFileSync(`/proc/${name}/environ`, "utf8").split("\0"); } catch { continue; }
      if (environ.includes(`${MARK_ENV}=${mark}`)) add(Number(name), environ.includes(`${KEEP_ENV}=1`));
    }
  } else if (process.platform !== "win32") {
    for (const raw of ps(["-axwwE", "-o", "pid=,command="]).split("\n")) {
      const line = `${raw.trim()} `;
      if (line.includes(` ${MARK_ENV}=${mark} `)) add(Number(line.split(" ")[0]), line.includes(` ${KEEP_ENV}=1 `));
    }
  }
  return found;
}

export const newMark = (): string => `${process.pid}.${crypto.randomUUID()}`;

/** What marks a command's processes, and what its signal guard reads. */
export const chatEnv = (mark: string, owned: readonly string[]) => ({
  [MARK_ENV]: mark,
  TOPICS_SIGNAL_GUARD_OWNED: owned.join(" "),
  TOPICS_SIGNAL_GUARD_PROTECT: String(process.pid),
});

/** What a command left running, without this server or anything above it. */
export function leftBehind(mark: string): ChatProcess[] {
  const found = scan(mark);
  if (found.length === 0) return found;
  const own = lineage(process.pid);
  return found.filter((p) => !own.has(p.pid));
}

const database = (): Database | null => (isDatabaseOpen() ? getDatabase() : null);

/** A chat and its sub-agents, however deep. An adopted chat is not one of them. */
const TREE = `WITH RECURSIVE mine(k) AS (
  VALUES (?) UNION
  SELECT s.session_key FROM subagents s JOIN mine ON s.parent_session_key = mine.k
  WHERE s.session_key IS NOT NULL AND s.adopted_at IS NULL)`;

type Row = ChatProcess & { sessionKey: string };

/**
 * The recorded processes that are still the same process; the dead rows go. A
 * row that now names this server, or something above it, is left out.
 */
function liveRows(db: Database, sessionKey: string): Row[] {
  const rows = db
    .query(`${TREE} SELECT session_key AS sessionKey, pid, started, keep FROM chat_processes WHERE session_key IN (SELECT k FROM mine)`)
    .all(sessionKey) as Row[];
  const own = lineage(process.pid);
  return rows.filter((row) => {
    if (startedOf(row.pid) === row.started) return !own.has(row.pid);
    try { db.run("DELETE FROM chat_processes WHERE session_key = ? AND pid = ? AND started = ?", [row.sessionKey, row.pid, row.started]); } catch { /* read-only server: the row stays dead */ }
    return false;
  });
}

export function recordProcesses(sessionKey: string, list: readonly ChatProcess[], db = database()): void {
  if (!db) return;
  for (const p of list) {
    db.run("INSERT OR REPLACE INTO chat_processes (session_key, pid, started, keep) VALUES (?, ?, ?, ?)", [sessionKey, p.pid, p.started, p.keep ? 1 : 0]);
  }
}

/** `pid:start` of what this chat and its sub-agents left running: the guard's list. */
export function ownedProcesses(sessionKey: string, db = database()): string[] {
  if (!db) return [];
  return liveRows(db, sessionKey).map((row) => `${row.pid}:${row.started}`);
}

/**
 * Stops what the chat left running, with its descendants: TERM, then KILL for
 * what is still the same process. A kept one and what is under it stays, and so
 * does this server and everything above it.
 */
export async function stopChatProcesses(sessionKey: string, db = database()): Promise<void> {
  if (!db || !sessionKey) return;
  const rows = liveRows(db, sessionKey);
  if (rows.every((row) => row.keep)) return;
  const children = new Map<number, number[]>();
  for (const line of ps(["-axo", "pid=,ppid="]).split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const protectedPids = lineage(process.pid);
  const kept = new Set(rows.filter((row) => row.keep).map((row) => row.pid));
  const targets = new Map<number, string>();
  const queue = rows.filter((row) => !row.keep).map((row) => row.pid);
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (pid <= 1 || protectedPids.has(pid) || kept.has(pid) || targets.has(pid)) continue;
    const started = startedOf(pid);
    if (!started) continue;
    targets.set(pid, started);
    queue.push(...(children.get(pid) ?? []));
  }
  const same = () => [...targets].filter(([pid, started]) => startedOf(pid) === started).map(([pid]) => pid);
  const signal = (name: "SIGTERM" | "SIGKILL") => {
    for (const pid of same()) try { process.kill(pid, name); } catch { /* gone meanwhile */ }
  };
  signal("SIGTERM");
  for (let waited = 0; waited < STOP_GRACE_MS && same().length > 0; waited += 100) await Bun.sleep(100);
  signal("SIGKILL");
}
