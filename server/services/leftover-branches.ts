/**
 * THE BRANCHES ALREADY LEFT BEHIND: a `topics/*` ref with no worktree, kept
 * because its squash-merged work once read "NOT merged" (`merged-pr-files.ts`).
 * Same rule as the cleanups: merged pull request and every file identical to the
 * merge commit → the branch goes (behind a custody ref); one differing file →
 * it stays, with the file named. No merged pull request → not ours to judge.
 * The pull requests come from one bulk listing (`merged-pr-index.ts`), so a branch
 * without one costs nothing. A pass judges at most `PER_PASS` of the others per
 * repository; where it stopped is written in the repository, so that the next one
 * resumes there, restart or not.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import { guardBranchDelete } from "./branch-custody";
import { checkMergedPr, differenceNote, type MergedPrDifference, type MergedPrVerdict } from "./merged-pr-files";
import { createMergedPrIndex, type MergedPrIndex } from "./merged-pr-index";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";

/** A branch the pass removed, or would remove. */
export interface LeftoverBranch {
  repoPath: string;
  branch: string;
  pr: number;
  projectId: string | null;
}

/** A branch that answered "keep" is judged again only after this long, unless its tip or pull request changes. */
const ASK_AGAIN_MS = 24 * 3600_000;
/** Each judged branch costs a handful of git processes. */
const PER_PASS = 100;
/** Local git config key: the last branch judged by a pass that reached the bound. */
const CURSOR_KEY = "topics.leftoverbranchcursor";

export interface LeftoverBranchDeps {
  index?: MergedPrIndex;
  run?: GitRunner;
  now?: () => number;
  log?: (line: string) => void;
}

export interface LeftoverRepo {
  repoPath: string;
  projectId?: string;
  /** Branches somebody still needs (an open card, a worktree row): never looked at. */
  held: ReadonlySet<string>;
  /** A branch kept because files differ from its merged pull request. */
  onDiffers?: (branch: string, difference: MergedPrDifference) => void;
}

/**
 * The projects' branches for the pass. A branch an open card names, or a worktree
 * row holds, is not looked at; a database that cannot say means no pass.
 */
export function leftoverRepos(from: {
  db: Database;
  worktrees: ReadonlyArray<{ branchName: string | null }>;
  projects: ReadonlyArray<{ path: string; id?: string }>;
  svc: { addComment(comment: { taskId: string; author: string; kind: "service"; once: boolean; content: string }): unknown };
  announce: (taskId: string) => void;
}): LeftoverRepo[] {
  const held = new Set<string>();
  const cardOf = new Map<string, string>();
  try {
    const rows = from.db.prepare(
      "SELECT id, status, COALESCE(archived, 0) AS archived, delivery_branch, prior_branch, base_branch, past_delivery_branches FROM tasks",
    ).all() as Array<Record<string, string | number | null>>;
    for (const r of rows) {
      if (r.delivery_branch) cardOf.set(String(r.delivery_branch), String(r.id));
      if (r.archived || r.status === "done") continue;
      for (const b of [r.delivery_branch, r.prior_branch, r.base_branch, ...String(r.past_delivery_branches ?? "").split(/\s+/)]) if (b) held.add(String(b));
    }
  } catch (err) { console.warn("[worktree-gc] leftover branches skipped, cards unreadable:", String(err)); return []; }
  for (const w of from.worktrees) if (w.branchName) held.add(w.branchName);
  const paths = new Map(from.projects.filter((p) => existsSync(p.path)).map((p) => [p.path, p.id]));
  return [...paths].map(([repoPath, projectId]) => ({
    repoPath,
    projectId,
    held,
    onDiffers: (branch, difference) => {
      const taskId = cardOf.get(branch);
      if (!taskId) return;
      try {
        from.svc.addComment({ taskId, author: "system", kind: "service", once: true, content: `⚠️ Il ramo \`${branch}\` resta: ${differenceNote(difference)}.` });
        from.announce(taskId);
      }
      catch (err) { console.warn("[worktree-gc] leftover branch note failed", err); }
    },
  }));
}

/** The sweep wired to what the server knows: cards, worktree rows and projects are read at every pass. */
export function createLeftoverPass(host: {
  db: Database;
  worktreeStore: { list(): ReadonlyArray<{ branchName: string | null }> };
  projectStore: { list?: () => ReadonlyArray<{ path: string; id: string }> };
  svc: Parameters<typeof leftoverRepos>[0]["svc"];
  announce: (taskId: string) => void;
  mergedPrIndex?: MergedPrIndex;
  run?: GitRunner;
  now?: () => number;
}) {
  const sweep = createLeftoverBranchSweep({ index: host.mergedPrIndex, run: host.run, now: host.now });
  return (mode: WorktreeGcMode) => sweep(leftoverRepos({
    db: host.db, svc: host.svc, announce: host.announce,
    worktrees: host.worktreeStore.list(), projects: host.projectStore.list?.() ?? [],
  }), mode);
}

export function createLeftoverBranchSweep(deps: LeftoverBranchDeps = {}) {
  const run = deps.run ?? defaultRunGit;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const index = deps.index ?? createMergedPrIndex();
  const asked = new Map<string, { at: number; verdict: MergedPrVerdict }>();

  /**
   * `remove` deletes what the rule allows and returns it. `saved`, where a branch
   * always stays (WORKTREE-09), and `list` delete nothing and return what would
   * go; `list` also writes nothing.
   */
  return async function sweep(repos: LeftoverRepo[], mode: WorktreeGcMode): Promise<LeftoverBranch[]> {
    const dry = mode !== "remove";
    const gone: LeftoverBranch[] = [];
    for (const { repoPath, projectId = null, held, onDiffers } of repos) {
      const refs = await run(repoPath, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads/topics/"]);
      const trees = await run(repoPath, ["worktree", "list", "--porcelain"]);
      // Without the list of checkouts nothing is safe to delete.
      if (refs.code !== 0 || trees.code !== 0) continue;
      const checkedOut = new Set(trees.stdout.split("\n").filter((l) => l.startsWith("branch refs/heads/")).map((l) => l.slice("branch refs/heads/".length).trim()));
      const free = refs.stdout.split("\n").map((l) => l.trim().split("\t")).filter(([b, tip]) => b && tip && !held.has(b) && !checkedOut.has(b)) as Array<[string, string]>;
      // No branch to judge, no question to GitHub.
      if (free.length === 0) continue;
      const merged = await index(repoPath);
      if (!merged.ok) { log(`[worktree-gc] rami rimasti di ${repoPath} saltati: PR unite illeggibili (${merged.error})`); continue; }
      // One fetch per repository and pass, however many merge commits the clone lacks.
      let fetched: ReturnType<GitRunner> | undefined;
      const fetchOnce: GitRunner = (cwd, args, opts) => (args[0] === "fetch" ? (fetched ??= run(cwd, args, opts)) : run(cwd, args, opts));
      const cursor = (await run(repoPath, ["config", "--local", "--get", CURSOR_KEY])).stdout.trim();
      free.sort(([a], [b]) => (a < b ? -1 : 1));
      // A dry pass starts from the top every time: what it already judged costs nothing.
      const next = dry ? 0 : Math.max(0, free.findIndex(([b]) => b > cursor));
      let judged = 0;
      let last = "";
      for (const [branch, tip] of [...free.slice(next), ...free.slice(0, next)]) {
        const pulls = merged.value.get(branch);
        if (!pulls) continue;
        const key = `${repoPath}\0${branch}\0${tip}\0${pulls[0]!.number}`;
        const before = asked.get(key);
        // A "keep" is trusted for a day. A "goes" is judged again before anything is
        // deleted (main may have taken the work back), and only a dry pass reuses it.
        const fresh = before && now() - before.at < ASK_AGAIN_MS && (dry || before.verdict.state !== "on-main");
        let verdict: MergedPrVerdict;
        if (fresh) verdict = before.verdict;
        else {
          // The bound: the rest waits for the next pass, which starts after `last`.
          if (judged === PER_PASS) {
            if (!dry) await run(repoPath, ["config", "--local", CURSOR_KEY, last]);
            break;
          }
          judged += 1;
          last = branch;
          verdict = await checkMergedPr(repoPath, branch, { lookup: async () => ({ ok: true, value: pulls }), run: fetchOnce });
          asked.set(key, { at: now(), verdict });
          if (verdict.state === "differs") log(`[worktree-gc] ramo ${branch} tenuto: ${differenceNote(verdict)}`);
        }
        if (verdict.state === "differs" && mode !== "list") onDiffers?.(branch, verdict);
        if (verdict.state !== "on-main") continue;
        if (dry) {
          log(`[worktree-gc] ${mode}, would go: branch ${branch} of ${repoPath} (PR #${verdict.pr} merged)`);
          gone.push({ repoPath, branch, pr: verdict.pr, projectId });
          continue;
        }
        const guard = await guardBranchDelete({ repoPath, branch, run });
        if (guard.verdict === "refuse") { log(`[worktree-gc] ramo ${branch} tenuto: ${guard.reason}`); continue; }
        // The expected old value makes this a no-op if the branch moved meanwhile.
        if ((await run(repoPath, ["update-ref", "-d", `refs/heads/${branch}`, tip])).code !== 0) continue;
        gone.push({ repoPath, branch, pr: verdict.pr, projectId });
        log(`[worktree-gc] ramo ${branch} rimosso: la PR #${verdict.pr} è unita e i file coincidono con ${verdict.mergeCommit.slice(0, 10)}`);
      }
    }
    return gone;
  };
}
