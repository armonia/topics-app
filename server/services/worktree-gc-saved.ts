/**
 * IS THIS FOLDER SAVED IN FULL? The one rule of `worktree_gc_mode = saved`, asked by every timed
 * road that removes a folder, through `cleanup-gate.ts`. It answers null only when it could read
 * everything and found nothing the machine would miss; any doubt, or a read that fails, is a reason.
 *
 * It is stricter than the sweep's own contract on purpose: nobody chose this removal. A commit that
 * sits on a local branch only is NOT saved here, even though the branch would outlive the folder.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isInsideDir } from "../lib/path-containment";
import { readProcessCwds, type ProcessRead } from "../lib/process-cwds";
import { SUBAGENT_RESUME_WINDOW_MS } from "../lib/subagent-store";
import { defaultRunGit, type GitRunner } from "./own-commits";
import { onlyInFolder } from "./worktree-gc-salvage";
import { canonicalPath, lockedByTopics, readLockOffDisk, worktreeAdminDir } from "./worktree-owner";

/** `repo`: the main checkout the folder belongs to. `branch`: the one its row or git's list names. */
export interface CleanupFolder { path: string; repo: string; branch: string | null; id?: string }

export interface SavedDb { prepare(sql: string): { all(...args: (string | number | null)[]): unknown[] } }

export interface SavedSources {
  /** Cards, agents and chats. Null = nobody can say who uses the folder, so it stays. */
  db: SavedDb | null;
  git?: GitRunner;
  readProcesses?: () => Promise<ProcessRead>;
  now?: () => number;
  /** The tips the remotes hold now; share one per process (`createRemoteTips`). */
  remoteTips?: RemoteTips;
}

const LS_REMOTE_TIMEOUT_MS = 30_000;
const TIPS_TTL_MS = 60_000;

export type RemoteTips = (repo: string) => Promise<{ tips: string[]; unread: string[] }>;

/**
 * Asked to the remotes themselves (`ls-remote`), never to `refs/remotes`: those still name a branch
 * that was deleted over there, and refreshing them would write in the person's repository.
 */
export function createRemoteTips(git: GitRunner = defaultRunGit, now: () => number = Date.now): RemoteTips {
  const memo = new Map<string, { at: number; answer: ReturnType<RemoteTips> }>();
  const ask: RemoteTips = async (repo) => {
    const list = await git(repo, ["remote"]);
    if (list.code !== 0) return { tips: [], unread: ["git remote"] };
    const tips = new Set<string>();
    const unread: string[] = [];
    for (const name of list.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const r = await git(repo, ["ls-remote", "--heads", name], { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: LS_REMOTE_TIMEOUT_MS });
      if (r.code !== 0) { unread.push(name); continue; }
      for (const line of r.stdout.split("\n")) {
        const sha = line.split("\t")[0]!;
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) tips.add(sha);
      }
    }
    return { tips: [...tips], unread };
  };
  return (repo) => {
    const known = memo.get(repo);
    if (known && now() - known.at < TIPS_TTL_MS) return known.answer;
    const answer = ask(repo);
    memo.set(repo, { at: now(), answer });
    return answer;
  };
}

function namesOf(path: string): string[] {
  const names = [path, canonicalPath(path)];
  try { names.push(realpathSync.native(path)); } catch { /* the first two are all there is */ }
  return [...new Set(names)];
}

/** An open card, an agent that runs or can be resumed, or an open chat. A table that cannot be read throws. */
function usedBy(f: CleanupFolder, names: string[], branches: string[], db: SavedDb, now: number): string | null {
  const marks = (n: number) => Array(n).fill("?").join(", ");
  const rows = db.prepare(`SELECT id, branch_name AS branch FROM worktrees WHERE abs_path IN (${marks(names.length)})`).all(...names) as { id: string; branch: string | null }[];
  const ids = [...new Set([...rows.map((r) => r.id), ...(f.id ? [f.id] : [])])];
  const all = [...new Set([...branches, ...rows.flatMap((r) => r.branch ?? [])])];
  // Every chat of the folder, not the first one: several can share it, each with a card of its own.
  const [card] = db.prepare(`
    SELECT status FROM tasks WHERE COALESCE(archived, 0) = 0 AND status <> 'done' AND (
      assigned_topic_id IN (SELECT id FROM topics WHERE worktree_id IN (${marks(ids.length)}))
      OR id IN (SELECT task_id FROM task_attempts WHERE state <> 'discarded' AND worktree_id IN (${marks(ids.length)}))
      OR delivery_branch IN (${marks(all.length)})) LIMIT 1`).all(...ids, ...ids, ...all) as { status: string }[];
  if (card) return `card non chiusa: ${card.status}`;

  const inside = (p: string) => [p, canonicalPath(p)].some((spelling) => names.some((n) => isInsideDir(spelling, n)));
  const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
  const agents = db.prepare("SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running' OR ended_at IS NULL OR ended_at > ?)").all(since) as { cwd: string }[];
  if (agents.some((a) => inside(a.cwd))) return "agente in corso o riprendibile";
  const chats = db.prepare("SELECT worktree_id AS worktreeId, project_path AS path FROM topics WHERE COALESCE(archived, 0) = 0 AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)")
    .all() as { worktreeId: string | null; path: string | null }[];
  return chats.some((c) => (c.worktreeId && ids.includes(c.worktreeId)) || (c.path && inside(c.path))) ? "chat non archiviata sulla cartella" : null;
}

async function unpublished(f: CleanupFolder, head: string, branches: string[], git: GitRunner, remoteTips: RemoteTips): Promise<string | null> {
  const mine = new Set([head]);
  for (const b of branches) {
    const r = await git(f.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}^{commit}`]);
    if (r.code === 0) mine.add(r.stdout.trim());
    else if (r.code !== 1) return "ramo illeggibile";
  }
  const { tips, unread } = await remoteTips(f.repo);
  const r = await git(f.path, ["rev-list", "--count", "--ignore-missing", "--stdin"], { stdin: `${[...mine, ...tips.map((t) => `^${t}`)].join("\n")}\n` });
  const n = r.code === 0 ? Number.parseInt(r.stdout, 10) : NaN;
  if (n === 0) return null;
  if (!Number.isFinite(n)) return "storia illeggibile";
  return unread.length ? `remoto illeggibile: ${unread.join(", ")}` : `commit non pubblicati: ${n}`;
}

/** Why the folder must stay, or null when everything in it is saved and nobody uses it. Never throws. */
export async function notFullySaved(f: CleanupFolder, src: SavedSources): Promise<string | null> {
  const git = src.git ?? defaultRunGit;
  try {
    lstatSync(f.path);
    const admin = worktreeAdminDir(f.path);
    if (!admin || !existsSync(admin)) return "cartella non registrata in git";
    const lock = readLockOffDisk(f.path);
    if (!lock) return "lucchetto illeggibile";
    if (lock.locked && !lockedByTopics(lock)) return "lucchetto di un altro";

    const head = await git(f.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const on = await git(f.path, ["symbolic-ref", "--short", "--quiet", "HEAD"]);
    if (head.code !== 0 || on.code > 1) return "git non risponde";
    const branches = [...new Set([f.branch, on.stdout.trim()].filter((b): b is string => !!b))];
    const names = namesOf(f.path);
    if (!src.db) return "registro illeggibile";
    const user = usedBy(f, names, branches, src.db, (src.now ?? Date.now)());
    if (user) return user;

    // Everything git reports, tool leftovers included: telling junk from work is a judgement, and nobody is here to make it.
    const status = await git(f.path, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
    if (status.code !== 0) return "git non risponde";
    const changed = status.stdout.split("\n").find((l) => l.trim());
    if (changed) return `file non salvati: ${changed.slice(3)}`;
    const only = await onlyInFolder(f.path, f.repo, git);
    if (only) return only;
    const local = await unpublished(f, head.stdout.trim(), branches, git, src.remoteTips ?? createRemoteTips(git));
    if (local) return local;

    // Last: it is the answer that ages fastest.
    const processes = await (src.readProcesses ?? readProcessCwds)();
    if ("unread" in processes) return `processi non leggibili: ${processes.unread}`;
    const inside = processes.find((p) => names.some((n) => isInsideDir(p.cwd, n)));
    return inside ? `processo nella cartella: ${inside.command || "senza nome"}` : null;
  } catch (err) {
    return `lettura fallita: ${(err as Error)?.message ?? err}`;
  }
}
