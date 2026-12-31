/**
 * Small readings the consumption tree needs about work that has no chat process
 * to name it: the project a detached process runs in, the services the system
 * keeps running, and the cards in line for another machine.
 */
import { basename, join, sep } from "node:path";
import type { Task } from "../services/task-shapes";
import { spawnBounded } from "../../scripts/lib/git/bounded-spawn";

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

/** Services come and go rarely: one listing per this long, not one per reading. */
const SUPERVISED_TTL_MS = 30_000;
/** The tree waits for this listing: a stuck service manager must not hold it. */
const SUPERVISOR_TIMEOUT_MS = 5_000;

const SUPERVISOR_LISTINGS: Partial<Record<NodeJS.Platform, string[][]>> = {
  darwin: [["launchctl", "list"]],
  linux: ["--system", "--user"].map((scope) => ["systemctl", scope, "show", "--property=MainPID", "--value", "*.service"]),
};

async function runListing(cmd: string[]): Promise<string> {
  try {
    const child = spawnBounded(cmd, { stdout: "pipe", stderr: "ignore", timeoutMs: SUPERVISOR_TIMEOUT_MS });
    return await new Response(child.stdout).text();
  } catch { return ""; }
}

/**
 * The pids the system's service manager started and keeps alive. They look like
 * work left behind (parent gone, a folder inside a project) and are not. The
 * pid is the first column of `launchctl list`, or a whole `systemctl` line.
 */
export function createSupervisedPids(platform: NodeJS.Platform = process.platform, run = runListing): () => Promise<ReadonlySet<number>> {
  let cached: { at: number; pids: ReadonlySet<number> } | null = null;
  return async () => {
    if (!cached || Date.now() - cached.at > SUPERVISED_TTL_MS) {
      const listings = await Promise.all((SUPERVISOR_LISTINGS[platform] ?? []).map(run));
      const pids = listings.flatMap((text) => text.split("\n")).map((line) => Number(line.split("\t")[0])).filter((pid) => pid > 1);
      cached = { at: Date.now(), pids: new Set(pids) };
    }
    return cached.pids;
  };
}
