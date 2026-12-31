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
 * A CLI that runs its own shell (Claude Code) records nothing: a test server it
 * left behind is found at archive time by the chat's name in the environment,
 * once the parent that started it is gone. Unix only.
 */
import type { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { getDatabase, isDatabaseOpen } from "../../scripts/lib/db/db";

const MARK_ENV = "TOPICS_PROC_CALL";
export const KEEP_ENV = "TOPICS_KEEP";
const SESSION_ENV = "TOPICS_SESSION_KEY";
const STOP_GRACE_MS = 3_000;
/** Topics' own daemons outlive their parent on purpose and are shared by all chats. */
const INFRASTRUCTURE = /ai-bridge|pty-bridge|turn-host/;
/** Never stopped as an orphan: an installed app, or a daemon other work may share. */
const NOT_A_TEST_SERVER = /\/Applications\/|\.app\/Contents\/|daemon/i;
/** An argument that names a configuration or a script. */
const CONFIG_FILE = /\.(toml|jsonc?|ya?ml|conf|[cm]?[jt]s)$/;
const TEMP_ROOTS = ["/tmp", "/var/tmp", "/var/folders", tmpdir()];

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

interface Carrier {
  pid: number;
  value: string;
  keep: boolean;
}

/** Every live process whose environment sets `name`, with the value it has. */
async function carriers(name: string): Promise<Carrier[]> {
  const found: Carrier[] = [];
  const prefix = `${name}=`;
  if (linux) {
    let pending = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
    // More than the system lets an environment be.
    const buffer = Buffer.allocUnsafe(1 << 22);
    // A program just launched reads empty until its `exec` ends: asked again.
    for (let round = 0; round < EXEC_WAITS && pending.length > 0; round++) {
      if (round > 0) await Bun.sleep(5);
      const again: string[] = [];
      for (const pid of pending) {
        let raw: string;
        // Another user's environment is not readable: it is not ours anyway.
        try { raw = environment(pid, buffer); } catch { continue; }
        if (raw === "") {
          if (mayBeInExec(pid)) again.push(pid);
          continue;
        }
        const environ = raw.split("\0");
        const entry = environ.find((e) => e.startsWith(prefix));
        if (entry) found.push({ pid: Number(pid), value: entry.slice(prefix.length), keep: environ.includes(`${KEEP_ENV}=1`) });
      }
      pending = again;
    }
  } else if (process.platform !== "win32") {
    const setting = new RegExp(` ${prefix}(\\S*) `);
    for (const raw of (await ps(["-axwwE", "-o", "pid=,command="])).split("\n")) {
      const line = `${raw.trim()} `;
      const value = setting.exec(line)?.[1];
      if (value !== undefined) found.push({ pid: Number(line.split(" ")[0]), value, keep: line.includes(` ${KEEP_ENV}=1 `) });
    }
  }
  return found;
}

async function withStart(list: readonly Carrier[]): Promise<ChatProcess[]> {
  const out: ChatProcess[] = [];
  for (const { pid, keep } of list) {
    const started = await startedOf(pid);
    if (started) out.push({ pid, started, keep });
  }
  return out;
}

/** Every live process whose environment carries `mark`. */
const scan = async (mark: string): Promise<ChatProcess[]> =>
  withStart((await carriers(MARK_ENV)).filter((c) => c.value === mark));

/** One reading for the chats closed together (a whole project). */
let reading: Promise<Carrier[]> | null = null;
const sessionCarriers = (): Promise<Carrier[]> =>
  (reading ??= carriers(SESSION_ENV).finally(() => { reading = null; }));

/** The working directory of a live process; empty when it cannot be read. */
async function cwdOf(pid: number): Promise<string> {
  if (linux) {
    try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return ""; }
  }
  return new Promise((resolve) => {
    execFile("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 5_000 }, (_, out) =>
      resolve(/^n(.*)$/m.exec(out ?? "")?.[1] ?? ""));
  });
}

/** macOS names its temporary folders both with and without `/private`. */
const bare = (path: string): string => path.replace(/^\/private(?=\/)/, "").replace(/\/+$/, "");

/** Its folder or its configuration is temporary, or in the chat's worktree. */
async function isTestServer(pid: number, command: string, worktrees: readonly string[]): Promise<boolean> {
  if (NOT_A_TEST_SERVER.test(command)) return false;
  const roots = [...TEMP_ROOTS, ...worktrees].map(bare).filter(Boolean);
  const inside = (path: string) => roots.some((root) => bare(path) === root || bare(path).startsWith(`${root}/`));
  return command.split(/[\s=]+/).some((word) => CONFIG_FILE.test(word) && inside(word)) || inside(await cwdOf(pid));
}

/**
 * The test servers that name one of these chats and whose parent is gone: the
 * topmost process naming them hangs from init (or the user's systemd), and it
 * passes `isTestServer`. What still hangs from a bridge or from this server is
 * managed, and stays.
 */
async function orphansOf(keys: ReadonlySet<string>, worktrees: readonly string[]): Promise<ChatProcess[]> {
  const marked = new Map((await sessionCarriers()).filter((c) => keys.has(c.value)).map((c) => [c.pid, c]));
  if (marked.size === 0) return [];
  const table = new Map<number, { parent: number; command: string }>();
  for (const line of (await ps(["-axwwo", "pid=,ppid=,command="])).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) table.set(Number(m[1]), { parent: Number(m[2]), command: m[3]! });
  }
  /** The orphaned process `pid` hangs from, itself included; 0 when it is managed. */
  const orphanRoot = (pid: number): number => {
    const seen = new Set<number>();
    for (let next = pid; !seen.has(next); ) {
      seen.add(next);
      const row = table.get(next);
      if (!row || INFRASTRUCTURE.test(row.command)) return 0;
      if (marked.has(row.parent)) { next = row.parent; continue; }
      return row.parent <= 1 || /systemd --user/.test(table.get(row.parent)?.command ?? "") ? next : 0;
    }
    return 0;
  };
  const lost: Carrier[] = [];
  for (const carrier of marked.values()) {
    const root = orphanRoot(carrier.pid);
    if (root && (await isTestServer(root, table.get(root)!.command, worktrees))) lost.push(carrier);
  }
  return withStart(lost);
}

/** Pids that stay whatever they name: what the Processes panel runs. Wired at boot. */
let sparedPids: () => readonly number[] = () => [];
export const spareFromChatStop = (pids: () => readonly number[]): void => { sparedPids = pids; };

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
 * Stops what the chat left running, recorded or orphaned, with its descendants: TERM, then KILL for
 * what is still the same process. A kept one and what is under it stays, and so
 * does this server and everything above it.
 */
export async function stopChatProcesses(sessionKey: string, db = database()): Promise<void> {
  if (!db || !sessionKey) return;
  const keys = db.query(`${TREE} SELECT k FROM mine`).all(sessionKey) as { k: string }[];
  const worktrees = db
    .query(`${TREE} SELECT w.abs_path AS path FROM topics t JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key IN (SELECT k FROM mine)`)
    .all(sessionKey) as { path: string }[];
  const orphans = await orphansOf(new Set(keys.map((row) => row.k)), worktrees.map((row) => row.path));
  const rows: ChatProcess[] = [...(await liveRows(db, sessionKey)), ...orphans];
  if (rows.every((row) => row.keep)) return;
  const children = new Map<number, number[]>();
  for (const line of (await ps(["-axo", "pid=,ppid="])).split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const protectedPids = await lineage(process.pid);
  const kept = new Set([...rows.filter((row) => row.keep).map((row) => row.pid), ...sparedPids()]);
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
