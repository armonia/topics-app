/**
 * MAIN, ON ORIGIN AFTER EVERY LAND.
 *
 * The land merges into the LOCAL `main` and, by design, never pushed: the
 * header of `task-automerge.ts` left that to "the release pipeline", which
 * does not exist. Measured 10/11/2026: the live checkout was 18 commits ahead
 * of origin (cards a9281987, 41036ba9, 57fe1061, 895ff2f8 and others in Done,
 * none of them on GitHub), and the same had happened at 00:40 with 0fee0f07.
 * A card in Done whose work is only on this disk is a card nobody else sees,
 * and the next PR merged on GitHub makes the two mains diverge.
 *
 * So `main` goes to origin right after the land, fast-forward ONLY: a plain
 * push (never forced) of `refs/heads/main`. If origin moved on its own and the
 * two diverged, origin/main is merged into the local main and the push retried;
 * a conflicting merge is aborted and reported. Nothing is rewritten.
 */
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { integrationBranch } from "../../scripts/lib/git/integration-branch";
import { publishMainDisabled } from "../../scripts/lib/git/branch-status";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import type { QueueMode } from "./merge-queue";

export type MainPush =
  | { ok: true; pushed: number }
  | { ok: false; reason: string };

/** Bounded git without prompts; two minutes for the push: it runs inside the land queue, and a hung one must not stall every card behind it. */
export const mainPushGit: GitRunner = (cwd, args) =>
  runGit(cwd, args, {
    timeoutMs: args[0] === "push" ? SPAWN_TIMEOUT.write : SPAWN_TIMEOUT.query,
    env: { GIT_TERMINAL_PROMPT: "0" },
  });

/** Real check: the origin's GitHub repo, then the cached merge-queue question. No GitHub origin: no queue. */
async function realQueueOn(repoPath: string): Promise<QueueMode> {
  const { githubPort } = await import("./ci-evidence");
  const port = githubPort();
  const repo = await port.repo(repoPath);
  return repo.ok && port.mergeQueue ? port.mergeQueue(repoPath, repo.value) : "off";
}

const tail = (s: string) => s.trim().split("\n").slice(-3).join(" ").slice(0, 300);

/**
 * Push local `branch` to origin once it is a fast-forward of
 * `origin/<branch>` (merging origin in first when they diverged). A repo without `origin`, or whose origin has no such
 * branch, is not ours to publish: `{ok:true, pushed:0}`.
 */
export async function pushMainToOrigin(
  repoPath: string,
  run: GitRunner = mainPushGit,
  requestedBranch?: string,
  queueOn: (repoPath: string) => Promise<QueueMode> = realQueueOn,
): Promise<MainPush> {
  const branch = requestedBranch ?? (await integrationBranch(repoPath, run));
  const remote = await run(repoPath, ["remote", "get-url", "origin"]);
  if (remote.code !== 0) return { ok: true, pushed: 0 };
  if (await publishMainDisabled(repoPath, run)) return { ok: true, pushed: 0 };
  const fetch = await run(repoPath, ["fetch", "--no-tags", "-q", "origin", branch]);
  if (fetch.code !== 0) return { ok: false, reason: `fetch di origin/${branch} fallito: ${tail(fetch.stderr ?? "") || "nessun motivo"}` };
  // Behind GitHub's merge queue main is never pushed: lands arrive through the queue and local main only
  // follows origin. Behind origin is the normal state, not a fault; ahead is work a push could never publish.
  const mode = branch === "main" ? await queueOn(repoPath).catch(() => "unknown" as const) : "off";
  // Unknown is never off: a push the ruleset refuses would leave local main diverging from origin.
  if (mode === "unknown") return { ok: false, reason: `stato della merge queue di ${branch} sconosciuto (GitHub non risponde): niente push, riprovo al giro successivo` };
  if (mode === "on") {
    const ahead = await run(repoPath, ["rev-list", "--count", `refs/remotes/origin/${branch}..refs/heads/${branch}`]);
    const n = ahead.code === 0 ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0;
    if (n === 0) return { ok: true, pushed: 0 };
    return { ok: false, reason: `merge queue attiva su ${branch}: ${n} commit del ${branch} locale non sono su origin e non si spingono, vanno portati con una PR` };
  }
  // One extra round covers origin moving again between our merge and our push.
  for (let attempt = 0; attempt < 3; attempt++) {
    const ahead = await run(repoPath, ["rev-list", "--count", `refs/remotes/origin/${branch}..refs/heads/${branch}`]);
    if (ahead.code !== 0) return { ok: true, pushed: 0 };
    const n = Number.parseInt(ahead.stdout.trim(), 10) || 0;
    if (n === 0) return { ok: true, pushed: 0 };
    const ff = await run(repoPath, ["merge-base", "--is-ancestor", `refs/remotes/origin/${branch}`, `refs/heads/${branch}`]);
    if (ff.code !== 0) {
      const merged = await mergeOriginInto(repoPath, run, branch);
      if (!merged.ok) return merged;
      continue;
    }
    const push = await run(repoPath, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    if (push.code === 0) return { ok: true, pushed: n };
    // Rejected because origin moved on: refresh it and go around again (never forced).
    const refetch = await run(repoPath, ["fetch", "--no-tags", "-q", "origin", branch]);
    const stillAhead = refetch.code === 0
      && (await run(repoPath, ["merge-base", "--is-ancestor", `refs/remotes/origin/${branch}`, `refs/heads/${branch}`])).code !== 0;
    if (!stillAhead || attempt === 2) return { ok: false, reason: `git push fallito: ${tail(push.stderr || push.stdout || "") || "nessun motivo"}` };
  }
  return { ok: false, reason: `push di ${branch} non riuscito: origin continua ad avanzare` };
}

/**
 * Origin is ahead and the histories diverged: merge `origin/<branch>` into the
 * local branch (never a rewrite, never a force). On conflict the merge is
 * aborted so the local branch is exactly as before, and the files are named.
 */
async function mergeOriginInto(repoPath: string, run: GitRunner, branch: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const head = await run(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim() !== branch) {
    return { ok: false, reason: `${branch} locale e origin/${branch} hanno storie divergenti: niente push (${branch} non è il ramo attivo, non posso fonderli)` };
  }
  const merge = await run(repoPath, ["merge", "--no-edit", `refs/remotes/origin/${branch}`]);
  if (merge.code === 0) return { ok: true };
  const conflicts = await run(repoPath, ["diff", "--name-only", "--diff-filter=U"]);
  const files = conflicts.stdout.trim().split("\n").filter(Boolean);
  await run(repoPath, ["merge", "--abort"]);
  const why = files.length ? `conflitto nei file: ${files.join(", ")}` : tail(merge.stderr || merge.stdout || "") || "nessun motivo";
  return { ok: false, reason: `${branch} locale e origin/${branch} hanno storie divergenti e la fusione non è riuscita (${why}): ${branch} locale è rimasto com'era` };
}

/**
 * The periodic half: every land that stayed behind (push timed out, network
 * down, origin diverged and then realigned) is pushed again, fast-forward
 * only. `onPushed` lets the caller turn the cards' `unpushed` into `landed`.
 *
 * Worktrees of one repository share one `main`: it is pushed once, from the
 * first of them, and `onPushed` is told for every one (each can be a project
 * with its own cards). On 25/11 the eleven worktrees of one repo each pushed
 * the same main every 10 minutes, and a pre-push hook refused it eleven times.
 */
export async function sweepUnpushedMains(
  repos: string[],
  onPushed: (repoPath: string, n: number) => void,
  run: GitRunner = mainPushGit,
  queueOn: (repoPath: string) => Promise<QueueMode> = realQueueOn,
  pauseMs = 0,
): Promise<Array<{ repo: string; result: MainPush }>> {
  const groups = new Map<string, string[]>();
  for (const repo of repos) {
    const common = await run(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => null);
    const key = common?.code === 0 && common.stdout.trim() ? common.stdout.trim() : repo;
    groups.set(key, [...(groups.get(key) ?? []), repo]);
  }
  const out: Array<{ repo: string; result: MainPush }> = [];
  let firstGroup = true;
  for (const [first, ...rest] of groups.values()) {
    // A breath between repositories: one git at a time, never a burst on every repo at once.
    if (!firstGroup && pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
    firstGroup = false;
    let result: MainPush;
    try { result = await pushMainToOrigin(first, run, undefined, queueOn); }
    catch (e) { result = { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
    // Only the worktree that pushed counts the commits; the others just learn that main is on origin.
    if (result.ok) { onPushed(first, result.pushed); for (const r of rest) onPushed(r, 0); }
    out.push({ repo: first, result });
  }
  return out;
}
