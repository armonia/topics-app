/**
 * The processes a chat's commands leave running (`native/turn-host/src/chat_procs.rs`).
 *
 * When a command ends, what it left running is whatever is still in its shell's
 * process group, or still carries its mark in the environment (the ones that
 * detached). The group is needed where the environment cannot be read: macOS
 * hides it for the system's own programs (`ssh`, `sleep`, `bash`). A process is
 * named by pid AND start mark, so a reused pid is never mistaken for it. The
 * signal guard lets the chat (or its parent) stop them in a later command, and
 * archiving the chat stops them unless they were declared with `TOPICS_KEEP=1`.
 * Unix only.
 */
import type { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { getDatabase, isDatabaseOpen } from "../db";

const MARK_ENV = "TOPICS_PROC_CALL";
export const KEEP_ENV = "TOPICS_KEEP";
const STOP_GRACE_MS = 3_000;

export interface ChatProcess {
  pid: number;
  started: string;
  keep: boolean;
}

const linux = process.platform === "linux";
/** Off the event loop: off Linux this runs after every command of a chat. */
const ps = (args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile("ps", args, { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 32 * 1024 * 1024 }, (error, out) => resolve(error ? "" : out));
  });

/** Parent and start mark of a live process; a zombie is not one. */
async function stat(pid: number): Promise<{ parent: number; started: string } | null> {
  if (process.platform === "win32") return null;
  if (!linux) {
    const [parent, state, ...started] = (await ps(["-o", "ppid=,stat=,lstart=", "-p", String(pid)])).trim().split(/\s+/);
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

export const startedOf = async (pid: number): Promise<string | null> => (await stat(pid))?.started ?? null;

/** `pid` and every process above it. */
async function lineage(pid: number): Promise<Set<number>> {
  const chain = new Set<number>();
  for (let next = pid; next > 1 && !chain.has(next); next = (await stat(next))?.parent ?? 0) chain.add(next);
  return chain;
}

/** How long a process still inside `exec` is waited for: 40 times 5 ms. */
const EXEC_WAITS = 40;
const KERNEL_THREAD_FLAG = 0x00200000;

/**
 * A live program, not a zombie nor a kernel thread: its empty environment means
 * it is in the middle of `exec`, or was really started with none.
 */
function mayBeInExec(pid: string): boolean {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(") ") + 2).split(" ");
    return fields[0] !== "Z" && (Number(fields[6]) & KERNEL_THREAD_FLAG) === 0;
  } catch {
    return false;
  }
}

/**
 * The environment in ONE read: the kernel answers a whole call from one memory
 * map, while a second call, after an `exec`, would end it halfway.
 */
function environment(pid: string, buffer: Buffer): string {
  const file = openSync(`/proc/${pid}/environ`, "r");
  try {
    return buffer.toString("utf8", 0, readSync(file, buffer, 0, buffer.length, null));
  } finally {
    closeSync(file);
  }
}

/** Every live process whose environment carries `mark`. */
async function scan(mark: string): Promise<ChatProcess[]> {
  const found: ChatProcess[] = [];
  const add = async (pid: number, keep: boolean) => {
    const started = await startedOf(pid);
    if (started) found.push({ pid, started, keep });
  };
  if (linux) {
    let pending = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
    // More than the system lets an environment be.
    const buffer = Buffer.allocUnsafe(1 << 22);
    // A program just launched reads empty until its `exec` ends: asked again.
    for (let round = 0; round < EXEC_WAITS && pending.length > 0; round++) {
      if (round > 0) await Bun.sleep(5);
      const again: string[] = [];
      for (const name of pending) {
        let raw: string;
        // Another user's environment is not readable: it is not ours anyway.
        try { raw = environment(name, buffer); } catch { continue; }
        if (raw === "") {
          if (mayBeInExec(name)) again.push(name);
          continue;
        }
        const environ = raw.split("\0");
        if (environ.includes(`${MARK_ENV}=${mark}`)) await add(Number(name), environ.includes(`${KEEP_ENV}=1`));
      }
      pending = again;
    }
  } else if (process.platform !== "win32") {
    for (const raw of (await ps(["-axwwE", "-o", "pid=,command="])).split("\n")) {
      const line = `${raw.trim()} `;
      if (line.includes(` ${MARK_ENV}=${mark} `)) await add(Number(line.split(" ")[0]), line.includes(` ${KEEP_ENV}=1 `));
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

/** The members of a process group, read from the process table alone. */
async function group(pgid: number): Promise<number[]> {
  return (await ps(["-axo", "pid=,pgid="]))
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, of]) => pid && of === pgid)
    .map(([pid]) => pid!);
}

/**
 * What a command left running, without this server or anything above it.
 * `shell` leads the command's own group (0: none). `declared`: the command itself
 * says `TOPICS_KEEP=1`, which counts for all it left, since an environment that is
 * hidden, or not yet the program's own, cannot say it.
 */
export async function leftBehind(mark: string, shell = 0, declared = false): Promise<ChatProcess[]> {
  const found = await scan(mark);
  if (shell > 1) {
    for (const pid of await group(shell)) {
      if (found.some((p) => p.pid === pid)) continue;
      const started = await startedOf(pid);
      if (started) found.push({ pid, started, keep: false });
    }
  }
  for (const p of found) p.keep ||= declared;
  if (found.length === 0) return found;
  const own = await lineage(process.pid);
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
async function liveRows(db: Database, sessionKey: string): Promise<Row[]> {
  const rows = db
    .query(`${TREE} SELECT session_key AS sessionKey, pid, started, keep FROM chat_processes WHERE session_key IN (SELECT k FROM mine)`)
    .all(sessionKey) as Row[];
  if (rows.length === 0) return rows;
  const own = await lineage(process.pid);
  const live: Row[] = [];
  for (const row of rows) {
    if ((await startedOf(row.pid)) === row.started) {
      if (!own.has(row.pid)) live.push(row);
      continue;
    }
    try { db.run("DELETE FROM chat_processes WHERE session_key = ? AND pid = ? AND started = ?", [row.sessionKey, row.pid, row.started]); } catch { /* read-only server: the row stays dead */ }
  }
  return live;
}

export function recordProcesses(sessionKey: string, list: readonly ChatProcess[], db = database()): void {
  if (!db) return;
  for (const p of list) {
    db.run("INSERT OR REPLACE INTO chat_processes (session_key, pid, started, keep) VALUES (?, ?, ?, ?)", [sessionKey, p.pid, p.started, p.keep ? 1 : 0]);
  }
}

/** `pid:start` of what this chat and its sub-agents left running: the guard's list. */
export async function ownedProcesses(sessionKey: string, db = database()): Promise<string[]> {
  if (!db) return [];
  return (await liveRows(db, sessionKey)).map((row) => `${row.pid}:${row.started}`);
}

/**
 * Stops what the chat left running, with its descendants: TERM, then KILL for
 * what is still the same process. A kept one and what is under it stays, and so
 * does this server and everything above it.
 */
export async function stopChatProcesses(sessionKey: string, db = database()): Promise<void> {
  if (!db || !sessionKey) return;
  const rows = await liveRows(db, sessionKey);
  if (rows.every((row) => row.keep)) return;
  const children = new Map<number, number[]>();
  for (const line of (await ps(["-axo", "pid=,ppid="])).split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const protectedPids = await lineage(process.pid);
  const kept = new Set(rows.filter((row) => row.keep).map((row) => row.pid));
  const targets = new Map<number, string>();
  const queue = rows.filter((row) => !row.keep).map((row) => row.pid);
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (pid <= 1 || protectedPids.has(pid) || kept.has(pid) || targets.has(pid)) continue;
    const started = await startedOf(pid);
    if (!started) continue;
    targets.set(pid, started);
    queue.push(...(children.get(pid) ?? []));
  }
  const same = async () => {
    const still: number[] = [];
    for (const [pid, started] of targets) if ((await startedOf(pid)) === started) still.push(pid);
    return still;
  };
  const signal = async (name: "SIGTERM" | "SIGKILL") => {
    for (const pid of await same()) try { process.kill(pid, name); } catch { /* gone meanwhile */ }
  };
  await signal("SIGTERM");
  for (let waited = 0; waited < STOP_GRACE_MS && (await same()).length > 0; waited += 100) await Bun.sleep(100);
  await signal("SIGKILL");
}
