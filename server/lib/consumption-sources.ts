/**
 * Two small readings the consumption tree needs about work that has no process
 * of its own to name it: the project a detached process runs in, and the cards
 * in line for another machine.
 */
import { basename, join, sep } from "node:path";
import type { Task } from "../services/task-shapes";

export interface ProjectFolder { name: string; path: string }

const inside = (dir: string, root: string) => dir === root || dir.startsWith(root + sep);

/**
 * The project a working directory belongs to: its folder, or one of the
 * worktrees kept for it (`<worktreesRoot>/<repo folder>/<name>`). The deepest
 * folder wins, so a project nested in another keeps its own processes.
 */
export function projectOfFolder(dir: string, projects: readonly ProjectFolder[], worktreesRoot: string): string | null {
  let best: { name: string; length: number } | null = null;
  for (const p of projects) {
    const path = p.path.replace(/[\\/]+$/, "");
    if (!path) continue;
    for (const root of [path, join(worktreesRoot, basename(path))]) {
      if (inside(dir, root) && (!best || root.length > best.length)) best = { name: p.name, length: root.length };
    }
  }
  return best?.name ?? null;
}

/** Reasons under which a card pinned to a machine is standing in line for it. */
const IN_LINE = new Set(["slot", "node_waking", "node_unreachable"]);

/** The cards of the queue that wait for a machine which is not this one. */
export function nodeWaiters<T extends Pick<Task, "status" | "parentTaskId" | "machineId" | "queueReason">>(cards: readonly T[], here: string | null): T[] {
  return cards.filter((c) => {
    if (c.status !== "todo" || c.parentTaskId || !c.queueReason) return false;
    const { kind } = c.queueReason;
    if (kind === "node_waking" || kind === "node_unreachable") return true;
    return IN_LINE.has(kind) && !!c.machineId && c.machineId !== here;
  });
}
