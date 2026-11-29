/**
 * THE PORTS OTHER WORK ALREADY HOLDS, as an agent reads them before starting a
 * dev server. Parallel cards on different worktrees all reach for 3000, 5173 or
 * 8080: the second server fails, or worse, the agent tests against the first
 * one's server. Pure on purpose: the route feeds it the listeners and the owner
 * of each pid, so the shaping is testable without a machine.
 */
import type { ListeningPort } from "./listening-ports";

export type PortInUse = { port: number; host: string; command: string; project: string | null };

/** Ports below this are system services, never a dev server anyone could be about to start. */
const FIRST_USER_PORT = 1024;

/** The last two path segments name a worktree well enough (`repo/worktree`) without leaking a home path. */
export function projectLabel(projectPath: string): string {
  const parts = projectPath.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join("/") || projectPath;
}

/**
 * Listeners an agent has to avoid: system ports and Topics' own port are left
 * out. `ownerOfPid` returns the project path of the Topics-tracked process whose
 * tree owns the pid, or undefined for a listener nobody here launched.
 */
export function portsInUse(
  listeners: ListeningPort[],
  ownerOfPid: (pid: number) => string | undefined,
  ownPort: number,
): PortInUse[] {
  return listeners
    .filter((l) => l.port >= FIRST_USER_PORT && l.port !== ownPort)
    .map((l) => {
      const owner = ownerOfPid(l.pid);
      return { port: l.port, host: l.host, command: l.command, project: owner ? projectLabel(owner) : null };
    })
    .sort((a, b) => a.port - b.port);
}

/** One line per port, plus the instruction an agent acts on. Empty list: nothing to avoid. */
export function formatPortsInUse(entries: PortInUse[]): string {
  if (!entries.length) return "";
  const lines = entries.map((e) => `  ${e.port} ${e.project ?? "not launched by Topics"} (${e.command})`);
  return `Ports already in use on this machine (pick a free one, e.g. via --port or PORT, before starting a server):\n${lines.join("\n")}`;
}

/** First tracked tree to claim a pid names its project; a pid appearing in two trees stays with the first. */
export function ownersFromTrees(trees: { projectPath: string; pids: number[] }[]): Map<number, string> {
  const owners = new Map<number, string>();
  for (const tree of trees) for (const pid of tree.pids) if (!owners.has(pid)) owners.set(pid, tree.projectPath);
  return owners;
}

/** Topics' own port: `BUN_PORT` when it is a usable number, the default server port otherwise. */
export function ownServerPort(env: Record<string, string | undefined>): number {
  return Number(env.BUN_PORT) || 3333;
}
