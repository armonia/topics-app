/**
 * IS THIS FOLDER SAVED IN FULL? The one rule of `worktree_gc_mode = saved`, asked by every timed
 * road that removes a folder, through `cleanup-gate.ts`. It answers null only when it could read
 * everything and found nothing the machine would miss; any doubt, or a read that fails, is a reason.
 *
 * It is stricter than the sweep's own contract on purpose: nobody chose this removal. A commit that
 * sits on a local branch only is NOT saved here, even though the branch would outlive the folder.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { captureWithDeadline } from "../lib/bounded-capture";
import { isRebuiltOrCopied } from "../../scripts/lib/git/own-ignored-file";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { readProcessCwds, type ProcessRead } from "../lib/process-cwds";
import { SUBAGENT_RESUME_WINDOW_MS } from "../lib/subagent-store";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import { onlyInFolder } from "./worktree-gc-salvage";
import { canonicalPath, listRepoWorktrees, lockedByTopics, pathKey, readLockOffDisk, worktreeAdminDir } from "./worktree-owner";

/** `repo`: the main checkout the folder belongs to. `branch`: the one its row or git's list names. */
export interface CleanupFolder {
  path: string;
  repo: string;
  branch: string | null;
  id?: string;
  /** The card whose closing asks: its own chats do not hold the folder. */
  closedCard?: string;
}

export interface SavedDb { prepare(sql: string): { all(...args: (string | number | null)[]): unknown[] } }

export interface SavedSources {
  /** Cards, agents and chats. Null = nobody can say who uses the folder, so it stays. */
  db: SavedDb | null;
  git?: GitRunner;
  readProcesses?: () => Promise<ProcessRead>;
  now?: () => number;
  /** The tips the remotes hold now; share one per process (`createRemoteTips`). */
  remoteTips?: RemoteTips;
  /** The links of a main checkout; share one per process (`createLinksOf`). */
  linksOf?: LinksOf;
}

const LS_REMOTE_TIMEOUT_MS = 30_000;
const TIPS_TTL_MS = 60_000;

export type RemoteTips = (repo: string) => Promise<{ tips: string[]; unread: string[] }>;

/**
 * Asked to the remotes themselves (`ls-remote`), never to `refs/remotes`: those still name a branch
 * that was deleted over there, and refreshing them would write in the person's repository.
 * The head a forge keeps for each pull request counts too: after a squash merge and a deleted branch
 * it is what still holds the commits. A remote without those refs answers with its branches only.
 */
export function createRemoteTips(git: GitRunner = defaultRunGit, now: () => number = Date.now): RemoteTips {
  const memo = new Map<string, { at: number; answer: ReturnType<RemoteTips> }>();
  const ask: RemoteTips = async (repo) => {
    const list = await git(repo, ["remote"]);
    if (list.code !== 0) return { tips: [], unread: ["git remote"] };
    const tips = new Set<string>();
    const unread: string[] = [];
    for (const name of list.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const r = await git(repo, ["ls-remote", name, "refs/heads/*", "refs/pull/*/head"], { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: LS_REMOTE_TIMEOUT_MS });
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

const FIND_TIMEOUT_MS = 60_000;

/** Every symbolic link of a checkout with the paths it stands for, or null when they could not all be read. */
export type LinksOf = (repo: string) => Promise<Array<{ link: string; targets: string[] }> | null>;

/** Windows has no `find`: the same list, walked here. Null when a folder cannot be read or the time runs out. */
async function walkLinks(root: string, deadline: number): Promise<string[] | null> {
  const links: string[] = [];
  const left = [root];
  while (left.length > 0) {
    if (Date.now() > deadline) return null;
    const dir = left.pop()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return null;
    for (const e of entries) {
      if (e.isSymbolicLink()) links.push(join(dir, e.name));
      else if (e.isDirectory() && e.name !== ".git") left.push(join(dir, e.name));
    }
  }
  return links;
}

async function linksUnder(repo: string): Promise<string[] | null> {
  if (process.platform === "win32") return walkLinks(repo, Date.now() + FIND_TIMEOUT_MS);
  const r = await captureWithDeadline(["/usr/bin/find", repo, "-name", ".git", "-prune", "-o", "-type", "l", "-print0"], FIND_TIMEOUT_MS);
  return r && r.exitCode === 0 ? r.text.split("\0").filter(Boolean) : null;
}

export function createLinksOf(now: () => number = Date.now): LinksOf {
  const memo = new Map<string, { at: number; answer: ReturnType<LinksOf> }>();
  const ask: LinksOf = async (repo) => {
    const found = await linksUnder(repo);
    if (!found) return null;
    return found.map((link) => {
      const targets: string[] = [];
      try { targets.push(resolve(dirname(link), readlinkSync(link))); } catch { /* gone meanwhile */ }
      try { targets.push(realpathSync(link)); } catch { /* it leads nowhere */ }
      return { link, targets };
    });
  };
  return (repo) => {
    const known = memo.get(repo);
    if (known && now() - known.at < TIPS_TTL_MS) return known.answer;
    const answer = ask(repo);
    memo.set(repo, { at: now(), answer });
    return answer;
  };
}

/** A line of `git status --porcelain --ignored` that is not `node_modules`: the only ignored thing nobody can miss. */
export const isKeptByStatus = (line: string): boolean => line.trim() !== "" && !/(^|\/)node_modules\/?$/.test(line.slice(3).trim());

/**
 * The first file git does not hold: changed, never added, or ignored. Asked of git by presence, never by name: `out/`,
 * `build/` and `*.log` are regenerable only until a person puts a video in there. An ignored path lets the folder go only
 * when every single file in it is a known script output or a byte copy of the one in `repo` (`isRebuiltOrCopied`).
 */
export async function fileOnlyInFolder(path: string, repo: string, git: GitRunner): Promise<string | null> {
  // `matching`: the path the ignore rule names (`client/node_modules/`), neither each file inside it nor the folder above.
  const status = await git(path, ["--no-optional-locks", "status", "--porcelain=v1", "--ignored=matching", "--ignore-submodules=none"]);
  if (status.code !== 0) return "git non risponde";
  const lines = status.stdout.split("\n").filter(isKeptByStatus);
  const changed = lines.find((l) => !l.startsWith("!! "));
  if (changed) return `file non salvati: ${changed.slice(3)}`;
  for (const l of lines) {
    if (!(await isRebuiltOrCopied(l.slice(3), path, repo))) return `file ignorato suo: ${l.slice(3)}`;
  }
  return null;
}

function namesOf(path: string): string[] {
  const names = [path, canonicalPath(path)];
  try { names.push(realpathSync.native(path)); } catch { /* the first two are all there is */ }
  return [...new Set(names)];
}

/** Who holds what: the directory a process works in, and every file it has open from anywhere. */
export const readOpenPaths = (): Promise<ProcessRead> => readProcessCwds({ files: true });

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

  // The chats of the card that is closing are over with it; anybody else's still holds.
  const own = new Set(f.closedCard
    ? (db.prepare("SELECT assigned_topic_id AS id FROM tasks WHERE id = ? UNION SELECT topic_id FROM task_attempts WHERE task_id = ?").all(f.closedCard, f.closedCard) as { id: string | null }[]).map((r) => r.id)
    : []);

  const inside = (p: string) => [p, canonicalPath(p)].some((spelling) => names.some((n) => isInsideDir(spelling, n)));
  const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
  // A closed card resumes nothing: only an agent still running counts for it.
  const agents = (f.closedCard
    ? db.prepare("SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND state = 'running'").all()
    : db.prepare("SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running' OR ended_at IS NULL OR ended_at > ?)").all(since)) as { cwd: string }[];
  if (agents.some((a) => inside(a.cwd))) return "agente in corso o riprendibile";
  // Two reads, each on `idx_topics_archived`: COALESCE walked every chat ever made. No value still means open.
  const openChats = (archived: string) => `SELECT id, worktree_id AS worktreeId, project_path AS path FROM topics WHERE archived ${archived} AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)`;
  const chats = db.prepare(`${openChats("= 0")} UNION ALL ${openChats("IS NULL")}`)
    .all() as { id: string; worktreeId: string | null; path: string | null }[];
  return chats.some((c) => !own.has(c.id) && ((c.worktreeId && ids.includes(c.worktreeId)) || (c.path && inside(c.path)))) ? "chat non archiviata sulla cartella" : null;
}

/** The local `main` of a project that never publishes: there it is where work is saved, its remote stands still. */
async function localMainWhereNothingIsPublished(db: NonNullable<SavedSources["db"]>, repo: string, git: GitRunner): Promise<string[]> {
  let silent: { path: string | null }[];
  try { silent = db.prepare("SELECT path FROM projects WHERE publish_mode = 'none'").all() as { path: string | null }[]; } catch { return []; }
  const here = canonicalPath(repo);
  if (!silent.some((p) => p.path && canonicalPath(p.path) === here)) return [];
  const r = await git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"]);
  return r.code === 0 ? [r.stdout.trim()] : [];
}

async function unpublished(f: CleanupFolder, head: string, branches: string[], git: GitRunner, remoteTips: RemoteTips, main: string[]): Promise<string | null> {
  const mine = new Set([head]);
  for (const b of branches) {
    const r = await git(f.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}^{commit}`]);
    if (r.code === 0) mine.add(r.stdout.trim());
    else if (r.code !== 1) return "ramo illeggibile";
  }
  const { tips, unread } = await remoteTips(f.repo);
  const r = await git(f.path, ["rev-list", "--count", "--ignore-missing", "--stdin"], { stdin: `${[...mine, ...[...tips, ...main].map((t) => `^${t}`)].join("\n")}\n` });
  const n = r.code === 0 ? Number.parseInt(r.stdout, 10) : NaN;
  if (n === 0) return null;
  if (!Number.isFinite(n)) return "storia illeggibile";
  return unread.length ? `remoto illeggibile: ${unread.join(", ")}` : `commit non pubblicati: ${n}`;
}

/** A registered checkout inside this one would go away with it: no mode allows that. */
export async function nestedCheckout(f: CleanupFolder, git: GitRunner): Promise<string | null> {
  const listed = await listRepoWorktrees(git, f.repo);
  if (!listed) return "git non risponde";
  const outer = pathKey(f.path);
  const inner = listed.find((w) => pathKey(w.path) !== outer && isInsideDir(pathKey(w.path), outer));
  return inner ? `contiene un'altra copia registrata in git: ${inner.path}` : null;
}

/**
 * The same rule for a folder that is no checkout (a card's evidence): no repository to ask, so the folder is walked
 * for the `.git` file a registered copy carries. Throws when a folder cannot be read.
 */
export async function nestedCheckoutUnder(dir: string): Promise<string | null> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === ".git") {
      const admin = worktreeAdminDir(dir);
      if (admin && existsSync(admin)) return `contiene un'altra copia registrata in git: ${dir}`;
    } else if (e.isDirectory()) {
      const inner = await nestedCheckoutUnder(join(dir, e.name));
      if (inner) return inner;
    }
  }
  return null;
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

    const early = await fileOnlyInFolder(f.path, f.repo, git);
    if (early) return early;
    const only = await onlyInFolder(f.path, f.repo, git);
    if (only) return only;
    const main = await localMainWhereNothingIsPublished(src.db, f.repo, git);
    const local = await unpublished(f, head.stdout.trim(), branches, git, src.remoteTips ?? createRemoteTips(git), main);
    if (local) return local;

    const links = await (src.linksOf ?? createLinksOf(src.now))(f.repo);
    if (!links) return "collegamenti del checkout principale illeggibili";
    const link = links.find((l) => l.targets.some((t) => names.some((n) => isInsideDir(t, n))));
    if (link) return `collegamento del checkout principale: ${link.link}`;

    const processes = await (src.readProcesses ?? readOpenPaths)();
    if ("unread" in processes) return `processi non leggibili: ${processes.unread}`;
    const inside = processes.find((p) => names.some((n) => isInsideDir(p.cwd, n)));
    if (inside) return `processo nella cartella: ${inside.command || "senza nome"}`;
    // The files again, last of all: the questions above take seconds, and somebody may have written meanwhile.
    return await fileOnlyInFolder(f.path, f.repo, git);
  } catch (err) {
    return `lettura fallita: ${(err as Error)?.message ?? err}`;
  }
}
