/**
 * The throwaway checkout a node delivery is measured on (`node-delivery-meter.ts`).
 *
 * Its release runs in the meter's `finally`, which a shutdown reaches right
 * before `process.exit` reaps every git group still alive: the release must
 * survive being cut at any point, which is why it goes through
 * `discardWorktree` and never through a bare `git worktree remove`.
 *
 * NO CHECKOUT OUTLIVES THE SERVER THAT OPENED IT. Surviving the cut is not
 * enough, because the release is the only thing that ever removed a checkout
 * and a dying process does not finish it. A measure lasts as long as the pull
 * request CI (up to an hour), while the production server restarted 49 times
 * from 21/11 22:56 to 23/11 14:34 (median gap 23 minutes): about one node
 * measure in three was cut (19 interruptions against 41 verdicts). On a restart
 * `process.exit` cuts the release (until 23/11 the whole `git worktree remove`,
 * now the prune and the delete of the copy moved aside), and a process that is
 * killed never gets there at all. The next release of the same card would sweep
 * the leftover, but a card that lands is never measured again: on 23/11 the
 * folder held 23 leftovers from 16/11 on, 8.67 GiB, and the Mac's backup
 * stopped for lack of disk. So what a previous process left is discarded when
 * the server starts (`sweep`), which needs nothing from the process that died.
 *
 * ONE ROOT PER TOPICS HOME. The checkouts live in `{worktree root}/_scratch/node-checks`
 * (they lived in $TMPDIR until worktree-standard T2), and the worktree root derives
 * from the server's Topics home: an e2e server (a TOPICS_HOME of its own) never
 * shares it with production, so its boot sweep cannot discard the checkouts
 * production is measuring on. The daemon lock is per home, so a root has one live
 * server, and its sweep only has to spare the leases of its own process.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { ASIDE_MARK, discardWorktree, dropRegistrationsOf, worktreeRepoOf, type DiscardDeps, type DiscardGit } from "../lib/worktree-discard";
import { installWorktreeDeps } from "../lib/worktree-install-deps";
import { scratchDir } from "./worktree-scratch";
import { addDetachedWorktree } from "./worktree-add";
import type { NodeDeliveryCheckout } from "./node-delivery-meter";

/**
 * What commit a node checkout should pin itself on: `deliveryCommit`, unless
 * the branch's own tip has already moved past it (a pre-review realign that
 * landed before a server restart, with the task row never recaptured to
 * follow). card a9093b8e (28/11): the row stayed on the pre-realign sha, the
 * meter kept measuring it, and the card never left review.
 *
 * `isAncestor(deliveryCommit, tip)` answers `null` when git cannot tell
 * (unknown ref, unreadable repo): that is not a "yes", so the call keeps the
 * row's own commit rather than guessing a target that might not even exist.
 */
export async function resolveNodeCheckoutTarget(
  deps: {
    resolveCommit: (repoPath: string, ref: string) => Promise<string | null>;
    isAncestor: (repoPath: string, commit: string, ref: string) => Promise<boolean | null>;
  },
  repoPath: string,
  branch: string,
  deliveryCommit: string,
): Promise<string> {
  const tip = await deps.resolveCommit(repoPath, branch).catch(() => null);
  if (!tip || tip === deliveryCommit) return deliveryCommit;
  const ahead = await deps.isAncestor(repoPath, deliveryCommit, tip).catch(() => null);
  return ahead === true ? tip : deliveryCommit;
}

/**
 * The lease `boot/tasks-router.ts` hands `node-delivery-meter.ts`: a node
 * checkout opened on `commit`, reattached onto the branch tip first when
 * `resolveNodeCheckoutTarget` says it has moved ahead (the restart case right
 * above). Pulled out of the router so the restart scenario can be driven
 * through the REAL closure in a test, not a stand-in that re-implements it
 * (card a9093b8e, giro 3: the stand-in never exercised the production code).
 */
export async function openNodeDeliveryCheckout(
  deps: {
    open(input: { repoPath: string; commit: string; branch?: string | null; taskId: string }): Promise<NodeDeliveryCheckout | null>;
    resolveCommit: (repoPath: string, ref: string) => Promise<string | null>;
    isAncestor: (repoPath: string, commit: string, ref: string) => Promise<boolean | null>;
  },
  args: { repoPath: string; branch: string; commit: string; taskId: string },
): Promise<NodeDeliveryCheckout | null> {
  const lease = await deps.open({ repoPath: args.repoPath, commit: args.commit, branch: args.branch, taskId: args.taskId });
  if (!lease) return null;
  // The row can be stale (a realign already moved the branch, but a restart
  // cut the measure before `recapture` wrote it back): reattach onto the tip
  // when it is actually ahead of the delivered commit, never behind — the
  // same move `reattach` does right after a realign that ran inside THIS
  // measure.
  const target = await resolveNodeCheckoutTarget(
    { resolveCommit: deps.resolveCommit, isAncestor: deps.isAncestor },
    args.repoPath, args.branch, args.commit,
  );
  if (target !== args.commit && lease.reattach) await lease.reattach(target).catch(() => undefined);
  return lease;
}

export interface NodeCheckWorktreeInput {
  git: DiscardGit;
  repoPath: string;
  /**
   * The delivered commit to measure, NOT the branch tip. A checkout attached
   * to the branch moves with it: if a land or a new delivery advances the
   * branch while the measure is running, HEAD jumps to the new commit but the
   * working tree is still the old one, and the verdict lands on the wrong
   * sha. Detaching HEAD on this commit pins the checkout to exactly what is
   * being measured, however the branch moves meanwhile.
   */
  commit: string;
  /**
   * The planted branch, when the caller knows its name. A fallback only: the
   * detach above always targets `commit` first. It exists for the case the
   * commit itself is not resolvable on this checkout yet (90cd0fcd, 2026-11-25:
   * the branch `topics/splendid-hummingbird` was there, the commit the card
   * carried was not, and the meter gave up for 15 hours instead of using what
   * the branch actually had).
   */
  branch?: string | null;
  /** Folder holding one checkout per run (`nodeCheckRoot()`). */
  root: string;
  taskId: string;
  resolveHead: (cwd: string) => Promise<string | null>;
  discard?: DiscardDeps;
  /** The binary that births the checkout; `null` leaves it to `git` (tests standing in for git). */
  birthBin?: string | null;
  /** How the checkout gets its packages (injectable for tests). */
  install?: (path: string) => Promise<unknown>;
  /** The run's own id (injectable for tests); a fresh one is drawn when omitted. */
  runId?: string;
}

/**
 * The folder this server keeps its checkouts in: `{worktree root}/_scratch/node-checks`.
 * The worktree root derives from the server's own Topics home, so two servers
 * with different homes (production, an e2e server) never share it, and no sweep
 * of one can reach the checkouts of the other.
 */
export function nodeCheckRoot(root?: string): string {
  return scratchDir("node-checks", root);
}

/**
 * One folder per RUN, not per card: the card id is only a human-readable
 * prefix. Two overlapping runs of the same card (a retry, a second check
 * queued behind the first) get different paths, so neither one's pre-add
 * discard can delete the folder the other is still working in.
 */
function checkPath(root: string, taskId: string, runId: string): string {
  return join(root, `${taskId.slice(0, 8)}-${runId}`);
}

export async function openNodeCheckWorktree(input: NodeCheckWorktreeInput): Promise<NodeDeliveryCheckout | null> {
  const { git, repoPath, commit } = input;
  const runId = input.runId ?? randomBytes(4).toString("hex");
  const path = checkPath(input.root, input.taskId, runId);
  await discardWorktree(git, repoPath, path, input.discard);
  // `--detach` on the delivered COMMIT, never on the branch: a branch ref can
  // already be checked out elsewhere (the project's own checkout, or a
  // worktree a cut release never got to discard), which git refuses as
  // "already used by worktree at …" (90cd0fcd, 2026-11-25: "no checkout to
  // measure on", repeated for 15 hours while the branch sat there, planted
  // and unread) — detaching on the commit never claims the branch, so it
  // never hits that refusal, and it also pins the checkout to exactly the
  // commit being measured even if the branch moves on meanwhile. A detach
  // never needs `--force` either, for the same reason.
  let added = await addDetachedWorktree(git, repoPath, path, commit, input.birthBin);
  // The commit itself can be unresolvable here (a stale `deliveryCommit`, or
  // an object store view that has not caught up with the plant yet) while the
  // branch the node planted is right there: retry on the branch tip instead
  // of giving up on a checkout the branch can still provide.
  if (added.code !== 0 && input.branch) {
    await discardWorktree(git, repoPath, path, input.discard);
    added = await addDetachedWorktree(git, repoPath, path, input.branch, input.birthBin);
  }
  if (added.code !== 0) {
    // An add that fails or hits its deadline half-way leaves its partial tree
    // (and, killed by SIGKILL, a locked registration): it goes now, not at the
    // next restart.
    await discardWorktree(git, repoPath, path, input.discard);
    return null;
  }
  // A LOCAL CHECK (typecheck, lint, unit tests) needs `node_modules`, which
  // `git worktree add` never materialises (shared with the agent worktrees,
  // `worktree-manager.ts`). Best-effort: a failed install must not stop the
  // measure, the gate the install was for goes red on its own instead.
  await (input.install ?? installWorktreeDeps)(path).catch((err) => console.warn(`[node-check-worktree] deps not installed in ${path}:`, err));
  return {
    cwd: path,
    head: () => input.resolveHead(path),
    // Moves the SAME detached worktree onto another commit of this same repo:
    // no new `worktree add`, no dependency reinstall. Used right after a
    // pre-review realign advances the real branch in a DIFFERENT worktree (see
    // `task-automerge.ts`'s `realign()`), so the check measures what just
    // landed there instead of the commit this checkout was opened on.
    reattach: async (commit) => (await git(path, ["checkout", "--detach", commit])).code === 0,
    release: () => discardWorktree(git, repoPath, path, input.discard),
  };
}

export interface NodeCheckWorktrees {
  open(input: { repoPath: string; commit: string; branch?: string | null; taskId: string }): Promise<NodeDeliveryCheckout | null>;
  /** Discard every checkout of the root this process does not hold. Returns the card folders it discarded. */
  sweep(): Promise<string[]>;
  /** Discard the idle checkouts kept for reuse (tests, shutdown). */
  drain(): Promise<void>;
}

/** What the server asks for (boot/tasks-router.ts): idle checkouts kept per repo, and for how long. The pool keeps none unless told to. */
export const IDLE_CHECKOUTS_PER_REPO = 1;
export const IDLE_CHECKOUT_TTL_MS = 30 * 60_000;

const DEPENDENCY_FILES = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];

/**
 * What decides whether the installed `node_modules` of a checkout still fits the
 * commit it was moved to: the manifests and lockfiles of the root and `client/`.
 */
export function depsFingerprint(path: string): string {
  const hash = createHash("sha1");
  for (const dir of [path, join(path, "client")]) {
    for (const name of DEPENDENCY_FILES) {
      try { hash.update(`${dir === path ? "" : "client/"}${name}\n`).update(readFileSync(join(dir, name))); } catch { /* absent */ }
    }
  }
  return hash.digest("hex");
}

interface IdleCheckout { path: string; repoPath: string; fingerprint: string; timer: ReturnType<typeof setTimeout> }

/**
 * The checkouts of one server: it opens them and knows which are leased, so its boot sweep spares them.
 *
 * WHAT A MEASURE WRITES. A fresh `git worktree add` materialises the whole tracked
 * tree (140 MB, 11k files on this repo) and the install adds `node_modules` on top:
 * the 19/12 18:20 born-scan saw 2.45 GiB of new files in one hour of node checks
 * (card 322eed1b traced the drop to these checkouts, not to native chats or swap).
 * So a released checkout is NOT thrown away straight: it stays idle (one per repo,
 * for `idleTtlMs`) and the next measure moves it with `checkout --detach` onto its
 * commit, which writes only the files that differ, and reinstalls only when a
 * manifest or lockfile changed. Isolation is the same as a fresh one: the reused
 * tree is `reset --hard` and `clean -ffdx` (everything untracked or ignored goes,
 * except `node_modules`) before it is handed out, a checkout is leased to ONE
 * measure at a time, and the boot sweep still discards whatever a process left.
 */
export function createNodeCheckWorktrees(
  deps: Omit<NodeCheckWorktreeInput, "repoPath" | "commit" | "taskId" | "runId"> & { maxIdlePerRepo?: number; idleTtlMs?: number },
): NodeCheckWorktrees {
  // A path is unique per call (its own run id), so two opens of the same card
  // never share a key here: one's release can never drop the other's entry.
  const leased = new Set<string>();
  const idle: IdleCheckout[] = [];
  const maxIdle = deps.maxIdlePerRepo ?? 0;
  const idleTtl = deps.idleTtlMs ?? IDLE_CHECKOUT_TTL_MS;
  const install = deps.install ?? ((path: string) => installWorktreeDeps(path));
  let sweeping: Promise<unknown> = Promise.resolve();

  async function discardIdle(entry: IdleCheckout): Promise<void> {
    clearTimeout(entry.timer);
    try { await discardWorktree(deps.git, entry.repoPath, entry.path, deps.discard); } finally { leased.delete(entry.path); }
  }

  /** Move an idle checkout of the same repo onto `commit`, clean. `null` when it cannot be reused (it is discarded then). */
  async function reuse(input: { repoPath: string; commit: string; branch?: string | null }): Promise<IdleCheckout | null> {
    const at = idle.findIndex((e) => e.repoPath === input.repoPath);
    if (at < 0) return null;
    const entry = idle.splice(at, 1)[0]!;
    clearTimeout(entry.timer);
    const ok = async (args: string[]) => existsSync(join(entry.path, ".git")) && (await deps.git(entry.path, args)).code === 0;
    let ready = await ok(["reset", "--hard", "-q"]) && await ok(["clean", "-ffdxq", "-e", "node_modules"]);
    if (ready) ready = await ok(["checkout", "--detach", "-f", "-q", input.commit]) || (!!input.branch && await ok(["checkout", "--detach", "-f", "-q", input.branch]));
    if (!ready) { await discardIdle(entry); return null; }
    return entry;
  }

  async function open(input: { repoPath: string; commit: string; branch?: string | null; taskId: string }): Promise<NodeDeliveryCheckout | null> {
    let path: string;
    let lease: NodeDeliveryCheckout | null = null;
    let fingerprint = "";
    let reused: IdleCheckout | null = null;
    // Taken before the first await, so a sweep or a second open never sees it as free.
    const candidate = idle.find((e) => e.repoPath === input.repoPath);
    if (candidate) { path = candidate.path; reused = await reuse(input); }
    else path = "";
    if (reused) {
      path = reused.path;
      fingerprint = depsFingerprint(path);
      if (fingerprint !== reused.fingerprint) {
        await install(path).catch((err) => console.warn(`[node-check-worktree] deps not reinstalled in ${path}:`, err));
        fingerprint = depsFingerprint(path);
      }
      lease = {
        cwd: path,
        head: () => deps.resolveHead(path),
        reattach: async (commit) => (await deps.git(path, ["checkout", "--detach", commit])).code === 0,
        release: () => discardWorktree(deps.git, input.repoPath, path, deps.discard),
      };
    } else {
      // Its own run id, drawn fresh on every call: never `deps.runId` (that one is
      // only for the bare `openNodeCheckWorktree` a test calls directly).
      const runId = randomBytes(4).toString("hex");
      path = checkPath(deps.root, input.taskId, runId);
      // Marked before the first await: the sweep checks it in the same synchronous step as its rename.
      leased.add(path);
      // A sweep's `worktree prune` running beside this `worktree add` can make the
      // add fail (git drops the empty `.git/worktrees` under it): the add waits.
      await sweeping.catch(() => undefined);
      // The pool's `install` is for reused checkouts; a fresh one keeps its own.
      lease = await openNodeCheckWorktree({ ...deps, ...input, runId, install: undefined }).catch(() => null);
      if (!lease) { leased.delete(path); return null; }
      fingerprint = depsFingerprint(path);
    }
    const checkoutPath = path;
    const base = lease;
    return {
      ...base,
      release: async () => {
        // Kept for the next measure of this repo when there is room; otherwise (or when it cannot be kept) discarded.
        const room = maxIdle > 0 && idle.filter((e) => e.repoPath === input.repoPath).length < maxIdle && existsSync(join(checkoutPath, ".git"));
        if (!room) {
          try { await base.release(); } finally { leased.delete(checkoutPath); }
          return;
        }
        const entry: IdleCheckout = { path: checkoutPath, repoPath: input.repoPath, fingerprint, timer: setTimeout(() => { const at = idle.indexOf(entry); if (at >= 0) idle.splice(at, 1); void discardIdle(entry).catch(() => undefined); }, idleTtl) };
        entry.timer.unref?.();
        idle.push(entry);
      },
    };
  }

  async function drain(): Promise<void> {
    for (const entry of idle.splice(0)) await discardIdle(entry).catch(() => undefined);
  }

  function sweep(): Promise<string[]> {
    const run = sweepOnce();
    sweeping = run;
    return run;
  }

  async function sweepOnce(): Promise<string[]> {
    let names: string[];
    try { names = readdirSync(deps.root); } catch { return []; }
    const gone: string[] = [];
    const repos = new Set<string>();
    // A copy a cut release moved aside belongs to its card's folder: the discard of that folder deletes it.
    for (const card of new Set(names.map((name) => name.split(ASIDE_MARK)[0]!))) {
      const path = join(deps.root, card);
      if (leased.has(path)) continue;
      // The registration is read from the folder, or from the copy a cut release moved aside.
      const repo = [card, ...names.filter((n) => n.startsWith(card + ASIDE_MARK))]
        .map((n) => worktreeRepoOf(join(deps.root, n)))
        .find((r): r is string => r !== null) ?? null;
      await discardWorktree(deps.git, repo, path, deps.discard);
      gone.push(path);
      if (repo) repos.add(repo);
    }
    // A folder with no `.git` file names no repository, but a sibling's does: drop its leftover registration.
    for (const repo of repos) for (const path of gone) await dropRegistrationsOf(repo, path);
    return gone;
  }

  return { open, sweep, drain };
}
