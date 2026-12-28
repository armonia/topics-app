/**
 * D20 visual proof for a card a NODE delivered.
 *
 * A node's branch is only planted in this machine's checkout: no worktree, no
 * topic. The review preview and `writeVisualProof` both work from a card's
 * worktree, so those cards never got a `visual-proof.json`, and the PR check
 * that wants one per touched `.tsx` had to be loosened for everybody.
 *
 * Route chosen: THIS machine lends the card a throwaway worktree of the planted
 * branch, runs the very same review preparation a local card goes through
 * (preview server, screenshots, proof written and committed), moves the branch
 * to the proof commit and removes the worktree. Writing it on the node instead
 * would need a browser there, and a node is any machine a person pairs: this
 * one already has the screenshot stack, the memory floor and the proof writer
 * in one place.
 *
 * What this machine's resources get:
 *  - the floor (memory and disk) is read BEFORE the checkout exists, and the
 *    "is there a `.tsx`" question is answered from the repo, not the worktree;
 *  - ONE proof at a time (a single-flight queue): two deliveries together would
 *    each read the same floor with nothing reserved and both start a server;
 *  - the checkout lives in the scratch root (`_scratch/node-proofs`), detached
 *    on the delivered commit (it never claims the branch, so a leftover can
 *    never block the land of the card), released with `discardWorktree` and
 *    swept at boot by `sweepScratch`;
 *  - `node_modules` is linked from the repo's own checkout, never installed;
 *  - the whole preparation has a deadline: past it the run is aborted, which kills
 *    the process tree it started (booting or registered, never a newer one of the
 *    card), and only once that is dead the checkout is removed and a note says so.
 */
import { existsSync, symlinkSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import type { RunGitResult } from "../lib/run-git";
import { discardWorktree, type DiscardDeps } from "../lib/worktree-discard";
import type { PreviewWorktree } from "./preview-manager";
import { addDetachedWorktree } from "./worktree-add";

export interface NodeProofDeps {
  /** The checkout the branch was planted in, `null` when this machine has none for the card. */
  repoPathOf(taskId: string): string | null;
  runGit(cwd: string, args: string[], opts: { timeoutMs: number }): Promise<RunGitResult>;
  /** The folder the throwaway checkouts live in (`scratchDir("node-proofs")`). */
  root: string;
  /** The floor: a sentence when one more server must not start, else `null`. Reads memory and disk. */
  /** The computer is hot: the proof, a full build of the interface, waits its turn like the rest. */
  hot?(): boolean;
  floorBlock(): string | null;
  /** Does the branch touch a file that needs a proof? Answered from the repo, no worktree needed. */
  touchesUi(taskId: string, repo: string, branch: string): boolean;
  /** Makes the card's worktree lookup answer with `wt` until the returned function runs. */
  lend(taskId: string, wt: PreviewWorktree): () => void;
  /** The preview manager's own review preparation: boots, photographs, writes and commits the proof. `signal` is aborted at the deadline. */
  prepare(taskId: string, signal: AbortSignal): Promise<void>;
  /** Resolves once what the abort of `signal` killed is dead: the server, registered or still booting, and a running prepare step. */
  abortSettled(signal: AbortSignal): Promise<void>;
  /** Stops the preview server the preparation started. */
  stopPreview(taskId: string): Promise<void>;
  /** The server is gone: the card must not keep its address or its "live on <url>" note. */
  closeCard(taskId: string): void;
  note(taskId: string, content: string): void;
  log(msg: string, err?: unknown): void;
  discard?: DiscardDeps;
}

export interface NodeProofOptions {
  /** Deadline for the whole preparation (boot, shots, proof commit). */
  proveTimeoutMs?: number;
  /** How long a closed floor is waited out before the proof is given up. */
  floorWaitMs?: number;
  floorPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What a person reads when the proof could not be written for a node card: the note, never a silent red. */
export const NODE_PROOF_NOTE_PREFIX = "Prova visiva D20: non scritta (consegna dal nodo).";

const DEFAULT_PROVE_TIMEOUT_MS = 6 * 60_000;
const DEFAULT_FLOOR_WAIT_MS = 4 * 60_000;
const DEFAULT_FLOOR_POLL_MS = 15_000;
const HEAT_WAIT_MS = 30 * 60_000;

/**
 * The worktrees lent to cards that have none of their own. The preview manager asks
 * `worktreeOf` for every card; a lent one answers only until its release runs, and a
 * worktree of the card's own always wins.
 */
export function createWorktreeLending() {
  const lent = new Map<string, PreviewWorktree>();
  return {
    lend(taskId: string, wt: PreviewWorktree): () => void {
      lent.set(taskId, wt);
      return () => { if (lent.get(taskId) === wt) lent.delete(taskId); };
    },
    /** `own` first, the lent one only when the card has no worktree of its own. */
    resolve(taskId: string, own: PreviewWorktree | null): PreviewWorktree | null {
      return own ?? lent.get(taskId) ?? null;
    },
  };
}

export interface NodeProver {
  /**
   * Returns the branch tip after the proof commit, or `null` when nothing was
   * written (no `.tsx` touched, or the reason went to a note). The throwaway
   * worktree is removed on every path.
   */
  prove(args: { taskId: string; projectId: string; branch: string }): Promise<string | null>;
}

export function createNodeProver(deps: NodeProofDeps, opts: NodeProofOptions = {}): NodeProver {
  const proveTimeoutMs = opts.proveTimeoutMs ?? DEFAULT_PROVE_TIMEOUT_MS;
  const floorWaitMs = opts.floorWaitMs ?? DEFAULT_FLOOR_WAIT_MS;
  const floorPollMs = opts.floorPollMs ?? DEFAULT_FLOOR_POLL_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Single flight: each proof starts when the previous one has finished, whatever its outcome.
  let tail: Promise<unknown> = Promise.resolve();

  /** Waits the floor out up to `floorWaitMs`. `null` = open, else the last sentence it said. */
  async function waitForFloor(): Promise<string | null> {
    let waited = 0;
    // Heat delays the proof without spending the floor's own patience; after half an hour it goes anyway.
    for (let held = 0; deps.hot?.() && held < HEAT_WAIT_MS; held += floorPollMs) await sleep(floorPollMs);
    for (;;) {
      const blocked = deps.floorBlock();
      if (!blocked) return null;
      if (waited >= floorWaitMs) return blocked;
      await sleep(floorPollMs);
      waited += floorPollMs;
    }
  }

  /** Links the repo's own `node_modules` (root and `client/`) into the checkout; returns the links made. */
  function linkDeps(repo: string, path: string): string[] {
    const links: string[] = [];
    for (const rel of ["node_modules", join("client", "node_modules")]) {
      const source = join(repo, rel);
      const target = join(path, rel);
      if (!existsSync(source) || existsSync(target) || !existsSync(dirname(target))) continue;
      try {
        symlinkSync(source, target, "junction");
        links.push(target);
      } catch (err) { deps.log(`[node-proof] link ${rel}`, err); }
    }
    return links;
  }

  /** The first dependency folder the preview needs and the repo lacks, `null` when all are there. */
  function missingDeps(repo: string): string | null {
    if (!existsSync(join(repo, "node_modules"))) return "node_modules";
    if (existsSync(join(repo, "client", "package.json")) && !existsSync(join(repo, "client", "node_modules"))) return "client/node_modules";
    return null;
  }

  async function run(args: { taskId: string; projectId: string; branch: string }): Promise<string | null> {
    const { taskId, projectId, branch } = args;
    const repo = deps.repoPathOf(taskId);
    if (!repo) return null;
    const note = (text: string) => deps.note(taskId, `${NODE_PROOF_NOTE_PREFIX} ${text}`);
    const git = (cwd: string, gitArgs: string[], timeoutMs: number = SPAWN_TIMEOUT.query) => deps.runGit(cwd, gitArgs, { timeoutMs });

    const before = await git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    if (before.code !== 0) return null;
    const delivered = before.stdout.trim();

    // Nothing to prove: no checkout, no floor read, no server.
    if (!deps.touchesUi(taskId, repo, branch)) return null;

    // No dependencies in the main checkout: the preview contract would run a full install inside the scratch checkout.
    const missing = missingDeps(repo);
    if (missing) {
      note(`Dipendenze non installate nel checkout principale (${missing}): nessuna prova, nessun checkout creato. Installale e rimanda la card al nodo (todo).`);
      return null;
    }

    const blocked = await waitForFloor();
    if (blocked) {
      note(
        `${blocked} Nessun server di anteprima avviato, quindi nessuna prova: la card resta senza e il passo delle PR resta rosso. ` +
        "Per uscirne libera memoria o disco su questa macchina e rimanda la card al nodo (todo): la consegna rifà la prova.",
      );
      return null;
    }

    const path = join(deps.root, `${taskId.slice(0, 8)}-${randomBytes(4).toString("hex")}`);
    let links: string[] = [];
    let release: (() => void) | null = null;
    let prepared = false;
    try {
      // `--detach` on the delivered COMMIT: never claims the branch, and pins the checkout to what was delivered.
      const add = await addDetachedWorktree((cwd, args) => git(cwd, args, SPAWN_TIMEOUT.long), repo, path, delivered);
      if (add.code !== 0) {
        note(`Non riesco a creare il checkout del ramo \`${branch}\`: ${add.stderr.trim() || "git non risponde"}.`);
        return null;
      }
      links = linkDeps(repo, path);

      const wt: PreviewWorktree = { id: `node-proof-${taskId}`, absPath: path, branchName: branch, projectId, mode: "branch" };
      release = deps.lend(taskId, wt);

      prepared = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = new AbortController();
      const prepRun = deps.prepare(taskId, abort.signal);
      const outcome = await Promise.race([
        prepRun.then(() => "done" as const),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), proveTimeoutMs); }),
      ]).finally(() => clearTimeout(timer));
      if (outcome === "timeout") {
        // The abort kills this run's process tree wherever the boot is; the checkout goes only after it is dead.
        abort.abort();
        await deps.abortSettled(abort.signal).catch((err) => deps.log(`[node-proof] abort ${taskId}`, err));
        note(`La preparazione dell'anteprima ha superato ${Math.round(proveTimeoutMs / 60_000)} minuti: server chiuso, checkout rimosso. Rimanda la card al nodo (todo) per riprovare.`);
        return null;
      }

      // The proof commit sits on the detached HEAD: the branch moves to it only if it is still where it was delivered.
      const head = await git(path, ["rev-parse", "HEAD"]);
      const tip = head.code === 0 ? head.stdout.trim() : "";
      if (!tip || tip === delivered) return null;
      const moved = await git(repo, ["update-ref", `refs/heads/${branch}`, tip, delivered]);
      if (moved.code !== 0) {
        note(`Il ramo \`${branch}\` è avanzato mentre scrivevo la prova: non la sovrascrivo. Rimanda la card al nodo (todo) per rifarla.`);
        return null;
      }
      return tip;
    } catch (err) {
      deps.log(`[node-proof] ${taskId}`, err);
      note(`${err instanceof Error ? err.message : String(err)}.`);
      return null;
    } finally {
      release?.();
      try { await deps.stopPreview(taskId); } catch (err) { deps.log(`[node-proof] stop preview ${taskId}`, err); }
      // The server is gone, so is the address `prepareForReview` wrote on the card.
      if (prepared) { try { deps.closeCard(taskId); } catch (err) { deps.log(`[node-proof] close card ${taskId}`, err); } }
      // A link is unlinked first: a recursive delete must never walk into the repo's own `node_modules`.
      for (const link of links) { try { unlinkSync(link); } catch (err) { deps.log(`[node-proof] unlink ${link}`, err); } }
      await discardWorktree((cwd, gitArgs) => git(cwd, gitArgs, SPAWN_TIMEOUT.long), repo, path, deps.discard).catch((err) => deps.log(`[node-proof] discard ${path}`, err));
    }
  }

  return {
    prove(args) {
      const next = tail.then(() => run(args), () => run(args));
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
