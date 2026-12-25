/**
 * WHAT A STOPPED CHAT LEFT LISTENING, AND NOBODY USES, IS CLOSED.
 *
 * On 24/12 eleven `node server.mjs` previews left by finished chats had been up
 * for 27 to 34 hours with nobody connected. A process is closed only when ALL of
 * this holds for twelve hours: a chat left it detached (`detached-lineage.ts`),
 * it listens on a TCP port, nobody connected to that port, its tree used no CPU,
 * the chat has been still that long, and it is not a declared service. The chat
 * gets one line with the command that brings it back.
 */
import type { TcpTable } from "./tcp-watch";
import { hasVisitor } from "./tcp-watch";

export const LEFTOVER_IDLE_MS = 12 * 60 * 60_000;

/** Above this share of one core, between two looks, a tree is working. */
const BUSY_CORE_SHARE = 0.01;

export interface LeftoverRow { pid: number; ppid: number; cpuSeconds: number; command: string }

/** When a candidate was first seen unused, and what it had spent at the last look. Persisted: the server restarts often. */
export type LeftoverState = Record<string, { since: number; at: number; cpuSeconds: number }>;

export interface LeftoverDeps {
  now(): number;
  /** Processes each chat left detached. */
  detached(): ReadonlyMap<string, readonly number[]>;
  rows(): readonly LeftoverRow[];
  tcp(): Promise<TcpTable | null>;
  /** The chat exists, has no turn open and nothing was said in it for `LEFTOVER_IDLE_MS`. */
  chatStill(sessionKey: string): boolean;
  /** Pids of declared services and of everything Topics manages itself (their trees are spared). */
  protectedPids(): ReadonlySet<number> | Promise<ReadonlySet<number>>;
  cwdOf(pid: number): string | null;
  kill(pid: number): Promise<void>;
  /** One line in the chat. */
  say(sessionKey: string, text: string): void;
  load(): LeftoverState;
  save(state: LeftoverState): void;
  log?(msg: string): void;
}

/** A single-quoted shell word. */
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function reopenLine(ports: readonly number[], cwd: string | null, command: string): string {
  const run = cwd ? `cd ${quote(cwd)} && ${command}` : command;
  return `Anteprima chiusa: la porta ${ports.join(", ")} era aperta da oltre 12 ore senza nessuno collegato. Per riaprirla: \`${run}\``; // allow-italian: chat line, like the preview notes
}

export async function sweepLeftoverPreviews(deps: LeftoverDeps): Promise<number[]> {
  const detached = deps.detached();
  const table = await deps.tcp();
  // Unreadable connections are not "nobody is connected".
  if (!table) return [];
  const rows = deps.rows();
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const protectedPids = await deps.protectedPids();
  const previous = deps.load();
  const next: LeftoverState = {};
  const closed: number[] = [];
  const t = deps.now();

  for (const [sessionKey, pids] of detached) {
    const mine = new Set(pids.filter((pid) => byPid.has(pid)));
    // The tops of what the chat left: closing one closes what it started.
    for (const top of [...mine].filter((pid) => !mine.has(byPid.get(pid)!.ppid))) {
      const tree = new Set([top]);
      for (let grew = true; grew;) {
        grew = false;
        for (const pid of mine) if (!tree.has(pid) && tree.has(byPid.get(pid)!.ppid)) { tree.add(pid); grew = true; }
      }
      const ports = [...new Set(table.listeners.filter((l) => tree.has(l.pid)).map((l) => l.port))].sort((a, b) => a - b);
      if (ports.length === 0) continue;
      const row = byPid.get(top)!;
      const key = `${top} ${row.command}`;
      const cpuSeconds = [...tree].reduce((sum, pid) => sum + byPid.get(pid)!.cpuSeconds, 0);
      const before = previous[key];
      const busy = !!before && cpuSeconds - before.cpuSeconds > ((t - before.at) / 1000) * BUSY_CORE_SHARE;
      const used = busy || ports.some((port) => hasVisitor(table, port)) || [...tree].some((pid) => protectedPids.has(pid));
      const since = used || !before ? t : before.since;
      if (used || t - since < LEFTOVER_IDLE_MS || !deps.chatStill(sessionKey)) {
        next[key] = { since, at: t, cpuSeconds };
        continue;
      }
      const cwd = deps.cwdOf(top);
      try {
        await deps.kill(top);
      } catch (err) {
        deps.log?.(`could not close pid ${top}: ${err instanceof Error ? err.message : String(err)}`);
        next[key] = { since, at: t, cpuSeconds };
        continue;
      }
      closed.push(top);
      deps.log?.(`${sessionKey}: closed pid ${top} on :${ports.join(",")}, unused for 12 h`);
      deps.say(sessionKey, reopenLine(ports, cwd, row.command));
    }
  }
  deps.save(next);
  return closed;
}
