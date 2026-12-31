/**
 * THE CONFLICT STEP (KANBAN-RECON-07). One place for what happens to a delivery
 * that does not merge, whichever door found it:
 *  - a conflict only on generated lists is cured here, with no agent turn;
 *  - anything else goes back to whoever wrote it, with the files and the cards
 *    that changed them, to redo the base with a rebase on a branch that needs
 *    no forced push;
 *  - after `MAX_CONFLICT_ROUNDS`, or when the board's cap of send backs refuses it, the card stops
 *    with the reason and is a person's;
 *  - on redelivery an earlier yes holds only when the work is the same, and the
 *    card's pull request is put on the delivered commit.
 * The rounds and the branch names it orders live in `card_step_log`, so a restart loses none.
 */
import type { Database } from "bun:sqlite";
import { githubPort, type GithubPort } from "./ci-evidence";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { changedBy, defaultGit, mainRefOf, probeMerge, refreshBase, sameWork, type ChangedBy, type Git, MIGRATIONS_MANIFEST } from "./conflict-git";
import { isPersonWord, type RedBounceComment } from "./red-bounce";
import { parseStatusEvent } from "../../shared/board-base";
import { HUMAN_AUTHOR } from "../../shared/board-parking";
import { hasStepOwnerTables, markConflictForPerson, reviewOkCommit, setReviewOk } from "./step-owners";
import { sameCommit } from "./reconciler/decide";
import type { Task, TaskService } from "./tasks";

export const MAX_CONFLICT_ROUNDS = 3;
const STUCK_NOTE = "Card ferma: il conflitto con main"; // allow-italian: user-facing board comment

export interface ConflictStepDeps {
  db: Database;
  svc: Pick<TaskService, "get" | "addComment" | "setLandIntent" | "setDeliveryBranch">;
  repoOf(taskId: string): Promise<string | null>;
  /** Takes the delivery snapshot again. */
  capture(taskId: string): Promise<boolean>;
  regenerate(cwd: string): Promise<{ code: number }>;
  /** The card's live local worktree, moved to a branch of this name; false = it has none. */
  switchBranch?(taskId: string, branch: string): Promise<boolean>;
  /** The card's runs happen on another machine, each born on a branch of its own. */
  onNode?(task: Task): boolean;
  git?: Git;
  github?: () => GithubPort;
  changed(taskId: string): void;
}

export type ConflictPlan =
  /** Cured with no agent: the card carries the new commit. */
  | { kind: "refreshed" }
  /** Nothing to do now: GitHub is behind, or a command failed and is tried again. */
  | { kind: "wait"; why: string }
  /** The cap is reached and said on the card. */
  | { kind: "exhausted" }
  /**
   * Send it back to its author with this message. Then `sent()` if the board took it, the only moment the
   * card's worktree moves to the new branch, or `capped()` if a cap of send backs refused it.
   */
  | { kind: "send"; message: string; sent(): Promise<void>; capped(): void };

interface LogRow { quote: string | null; owner: string | null; at: string }

function rows(db: Database, cardId: string, step: string): LogRow[] {
  return db.query("SELECT quote, owner, at FROM card_step_log WHERE card_id = ? AND step = ? ORDER BY rowid").all(cardId, step) as LogRow[];
}

function write(db: Database, cardId: string, step: string, quote: string, owner: string | null = null): void {
  db.run("INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?, ?, ?, 'system', ?, ?)", [cardId, step, owner, quote, new Date().toISOString()]);
}

type ThreadEntry = RedBounceComment & { createdAt?: string | null };

/**
 * A person's yes to the land is taken back by what they do after it: a word on the card, or sending it back from
 * review (a reject with no comment leaves only the status row). `since` = when that yes was last known to stand.
 */
function yesWithdrawn(comments: readonly ThreadEntry[], since: string): boolean {
  return comments.some((c) => {
    if ((c.createdAt ?? "") < since) return false;
    if (isPersonWord(c)) return true;
    if (c.kind !== "status" || c.author !== HUMAN_AUTHOR || c.origin === "api" || c.origin === "mcp") return false;
    const move = parseStatusEvent(c.content);
    return move?.from === "review" && move.to !== "done";
  });
}

/** Rounds since a person last wrote on the card. */
export function conflictRounds(db: Database, cardId: string, comments: ReadonlyArray<Parameters<typeof isPersonWord>[0] & { createdAt?: string | null }>): number {
  const since = comments.filter(isPersonWord).reduce((max, c) => ((c.createdAt ?? "") > max ? c.createdAt! : max), "");
  return rows(db, cardId, "conflict_round").filter((r) => r.at > since).length;
}

/**
 * One row per send back, the same commit handed in again included; `held` = the yes a person had given
 * about it, kept when that commit comes round once more unless they took it back in between.
 */
export function recordConflictRound(db: Database, cardId: string, commit: string, comments: readonly ThreadEntry[], held: string | null = null): void {
  const before = rows(db, cardId, "conflict_round").filter((r) => r.quote === commit).at(-1);
  const carried = before && !yesWithdrawn(comments, before.at) ? before.owner : null;
  write(db, cardId, "conflict_round", commit, held ?? carried);
}

/** The delivered commit the cap left to a person, or null. */
export function stuckConflictCommit(db: Database, cardId: string): string | null {
  return rows(db, cardId, "conflict_exhausted").at(-1)?.quote ?? null;
}

/** The branch this card's work moved to from `from`, as the step ordered it (`owner` = from, `quote` = to). */
export function redoneBranch(db: Database, cardId: string, from: string): string {
  if (!hasStepOwnerTables(db)) return from;
  const orders = rows(db, cardId, "conflict_branch");
  const seen = new Set([from]);
  let name = from;
  for (;;) {
    const next = orders.filter((o) => o.owner === name).at(-1)?.quote;
    if (!next || seen.has(next)) return name;
    seen.add(next);
    name = next;
  }
}

const orderBranch = (db: Database, cardId: string, from: string, to: string) => write(db, cardId, "conflict_branch", to, from);

/** Drops the branches left behind by a redone base: their tip is a delivery sent back for its conflict. */
export async function withoutRedoneBranches<T extends { branch: string }>(
  db: Database, cardId: string, worktree: string, stray: readonly T[], git: Git = defaultGit,
): Promise<T[]> {
  if (!hasStepOwnerTables(db)) return [...stray];
  const sentBack = rows(db, cardId, "conflict_round").map((r) => r.quote);
  const kept: T[] = [];
  for (const s of stray) {
    const tip = (await git(worktree, ["rev-parse", "--verify", "--quiet", `refs/heads/${s.branch}`])).stdout.trim();
    if (!sentBack.some((commit) => sameCommit(commit, tip))) kept.push(s);
  }
  return kept;
}

const fileList = (files: readonly string[]) => files.slice(0, 20).map((f) => `- ${f}`).join("\n");

const whoLines = (who: readonly ChangedBy[]) => who.map((w) => `- ${w.card ? `card ${w.card}: ` : ""}${w.title}`).join("\n");

export interface Instructions {
  files: readonly string[];
  who: readonly ChangedBy[];
  /** The branch to rebase on; null = the current one, never published. */
  newBranch: string | null;
  /** A run on another machine: it must stay on its branch, and the board publishes it. */
  node?: boolean;
}

/** What the author reads: the files, who changed them, and how to redo the base. */
export function conflictInstructions({ files, who, newBranch, node }: Instructions): string {
  const branch = node
    ? "La corsa nasce già su un ramo nuovo: resta su quello, senza cambiarlo né pubblicarlo a mano. " // allow-italian: the message the agent reads
    : newBranch
    // The worktree may already be there: the board moves it once the send back is accepted.
    ? `Lavora sul ramo nuovo \`${newBranch}\`: se il worktree non è già lì, \`git switch -c ${newBranch}\`. ` // allow-italian: the message the agent reads
    : "";
  const publish = newBranch
    ? "Poi pubblica il ramo nuovo con `git push -u origin HEAD` (nessun push forzato: la PR nuova sostituisce la vecchia). " // allow-italian: the message the agent reads
    : "";
  return [
    "Il ramo consegnato è in conflitto con main: tocca a te, che hai scritto la modifica.", // allow-italian: the message the agent reads
    files.length ? `File in conflitto:\n${fileList(files)}` : "",
    who.length ? `Su main li ha cambiati:\n${whoLines(who)}\nIl loro lavoro deve restare, insieme al tuo.` : "", // allow-italian: the message the agent reads
    `${branch}Rifai la base: \`git fetch origin main && git rebase origin/main\` (senza un remote: \`git rebase main\`), mai un merge di main nel ramo; risolvi durante la rebase e \`git rebase --continue\`. ${publish}Infine rimetti in review.`, // allow-italian: the message the agent reads
  ].filter(Boolean).join("\n\n");
}

export function createConflictStep(deps: ConflictStepDeps) {
  const { db, svc } = deps;
  const git = deps.git ?? defaultGit;

  const cardOfCommit = (sha: string) =>
    db.query("SELECT id, text AS title FROM tasks WHERE delivery_commit = ? LIMIT 1").get(sha) as { id: string; title: string } | null;

  const say = (taskId: string, content: string, replaces?: string) => {
    svc.addComment({ taskId, author: "system", kind: "service", content, ...(replaces ? { replaces, once: true } : {}) });
    deps.changed(taskId);
  };

  /** A name past every `-rN` the card has, here or on origin: the rounds restart, the names never do. */
  async function nextBranch(repo: string, task: Task): Promise<string> {
    const stem = task.deliveryBranch!.replace(/-r\d+$/, "");
    const here = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]);
    const there = await git(repo, ["ls-remote", "--heads", "origin", `refs/heads/${stem}-r*`], SPAWN_TIMEOUT.write);
    const names = [task.deliveryBranch!, ...(task.pastDeliveryBranches ?? []), ...`${here.stdout}\n${there.stdout}`.split("\n")]
      .map((line) => line.trim().replace(/^.*\s/, "").replace(/^refs\/(heads|remotes\/origin)\//, ""));
    const taken = names
      .filter((name) => name.startsWith(`${stem}-r`))
      .map((name) => name.slice(stem.length + 2))
      .filter((n) => /^\d+$/.test(n))
      .map(Number);
    return `${stem}-r${Math.max(1, ...taken) + 1}`;
  }

  function exhaust(task: Task, files: readonly string[], after = `dopo ${MAX_CONFLICT_ROUNDS} giri`): ConflictPlan { // allow-italian: user-facing board comment
    const commit = task.deliveryCommit!;
    markConflictForPerson(db, task.id, commit);
    // Every time, a land asked again on the same stuck commit too: left in place, the sweep queues it forever.
    svc.setLandIntent({ taskId: task.id, who: null });
    if (!sameCommit(stuckConflictCommit(db, task.id), commit)) {
      write(db, task.id, "conflict_exhausted", commit);
      say(task.id, `${STUCK_NOTE} c'è ancora ${after}.${files.length ? ` File: ${files.slice(0, 20).join(", ")}.` : ""} Tocca a: una persona.`, STUCK_NOTE); // allow-italian: user-facing board comment
    }
    return { kind: "exhausted" };
  }

  const send = (task: Task, message: string, files: readonly string[], newBranch: string | null = null): ConflictPlan => ({
    kind: "send",
    message,
    sent: async () => {
      if (newBranch) orderBranch(db, task.id, task.deliveryBranch!, newBranch);
      // A person's "land it" was about this content: it waits to see what comes back.
      const asked = task.landIntent === "human";
      const comments = svc.get(task.id)?.comments ?? [];
      const askedAt = (db.query("SELECT land_intent_at AS at FROM tasks WHERE id = ?").get(task.id) as { at: string | null } | null)?.at;
      const held = asked && !(askedAt && yesWithdrawn(comments, askedAt)) ? "human" : null;
      recordConflictRound(db, task.id, task.deliveryCommit!, comments, held);
      if (asked) svc.setLandIntent({ taskId: task.id, who: null });
      if (newBranch) await deps.switchBranch?.(task.id, newBranch).catch(() => false);
    },
    capped: () => { exhaust(task, files, "e la card è al tetto dei rimandi"); }, // allow-italian: user-facing board comment
  });

  return {
    /**
     * `files` are the ones the caller saw conflict, when it knows them; `force`
     * = the land itself saw a conflict, so "nothing mechanical to do" is the author's.
     */
    async plan(taskId: string, opts: { files?: readonly string[]; force?: boolean } = {}): Promise<ConflictPlan> {
      const got = svc.get(taskId);
      const task = got?.task;
      if (!task?.deliveryBranch || !task.deliveryCommit) return { kind: "wait", why: "the card carries no delivery" };
      const repo = await deps.repoOf(taskId);
      if (!repo) {
        // No checkout to read: back to the author with what the caller saw, rounds counted all the same.
        const files = [...(opts.files ?? [])];
        if (conflictRounds(db, taskId, got!.comments) >= MAX_CONFLICT_ROUNDS) return exhaust(task, files);
        return send(task, conflictInstructions({ files, who: [], newBranch: null }), files);
      }
      const base = await mainRefOf(git, repo);
      const commit = task.deliveryCommit;
      let files = [...(opts.files ?? [])];
      const probe = await probeMerge(git, repo, base, commit);
      if (probe.state === "conflict") files = [...new Set([...files, ...probe.files])];

      if (files.every((f) => f === MIGRATIONS_MANIFEST) && probe.state !== "unknown") {
        const fresh = await refreshBase(git, repo, base, task.deliveryBranch, commit, deps.regenerate);
        // A cure that fails while a merge is being made counts as a round: the author takes it.
        if (fresh.kind === "failed" && !opts.force) return { kind: "wait", why: fresh.why };
        if (fresh.kind === "needs_author") files = fresh.files;
        else if (fresh.kind === "nothing" && !opts.force) return { kind: "wait", why: "main is already in the branch" };
        else if (fresh.kind === "refreshed") {
          const reviewed = reviewOkCommit(db, taskId);
          const same = await sameWork(git, repo, base, commit, fresh.commit);
          await deps.capture(taskId);
          if (same && sameCommit(reviewed, commit)) setReviewOk(db, taskId, fresh.commit);
          if (!same && task.landIntent === "human") svc.setLandIntent({ taskId, who: null });
          say(taskId, `Main è stato unito nel ramo \`${task.deliveryBranch}\` e l'elenco delle migrazioni rigenerato, senza un turno di agente (commit \`${fresh.commit.slice(0, 10)}\`).`); // allow-italian: user-facing board comment
          return { kind: "refreshed" };
        }
      }

      const round = conflictRounds(db, taskId, got!.comments);
      if (round >= MAX_CONFLICT_ROUNDS) return exhaust(task, files);
      const node = deps.onNode?.(task) ?? false;
      const published = !node && (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${task.deliveryBranch}`])).code === 0;
      const newBranch = published ? await nextBranch(repo, task) : null;
      const who = await changedBy(git, repo, base, commit, files, cardOfCommit);
      return send(task, conflictInstructions({ files, who, newBranch, node }), files, newBranch);
    },

    /**
     * A card back in review: once per delivered commit, keeps or drops the yes
     * given before the conflict and puts the pull request on the new commit.
     * True = something on the card changed.
     */
    async settle(taskId: string): Promise<boolean> {
      // The row and the log first: the sweep asks every review card, and reading one loads its whole thread.
      const row = db.query("SELECT status, delivery_branch AS branch, delivery_commit AS commitSha FROM tasks WHERE id = ?").get(taskId) as
        { status: string; branch: string | null; commitSha: string | null } | null;
      if (row?.status !== "review" || !row.branch || !row.commitSha) return false;
      const commit = row.commitSha;
      if (rows(db, taskId, "delivery_settled").some((r) => r.quote === commit)) return false;
      const task = svc.get(taskId)?.task;
      if (!task) return false;
      const repo = await deps.repoOf(taskId);
      if (!repo) return false;
      let changed = false;
      const last = rows(db, taskId, "conflict_round").at(-1);
      if (last?.owner === "human" && last.quote && !sameCommit(last.quote, commit)) {
        const same = await sameWork(git, repo, await mainRefOf(git, repo), last.quote, commit);
        // Read after the git calls: a word written while they ran counts too.
        const withdrawn = yesWithdrawn(svc.get(taskId)?.comments ?? [], last.at);
        if (same && !withdrawn) svc.setLandIntent({ taskId, who: "human" });
        say(taskId, !same
          ? "Il contenuto è cambiato rifacendo la base: l'approvazione di prima non vale, la consegna si rivede." // allow-italian: user-facing board comment
          : withdrawn
          ? "Base rifatta con contenuto identico, ma dopo il conflitto hai scritto sulla card o l'hai rimandata: l'approvazione di prima non vale." // allow-italian: user-facing board comment
          : "Base rifatta con contenuto identico: l'approvazione dell'unione resta valida."); // allow-italian: user-facing board comment
        changed = true;
      }
      const aligned = await alignPullRequest(repo, task);
      if (aligned !== "retry") write(db, taskId, "delivery_settled", commit);
      return changed || aligned === "moved";
    },
  };

  /** The open pull request of the card shows the delivered commit, with no forced push. */
  async function alignPullRequest(repo: string, task: Task): Promise<"moved" | "same" | "retry"> {
    const port = (deps.github ?? githubPort)();
    const origin = await git(repo, ["remote", "get-url", "origin"]);
    if (origin.code !== 0 || !/github\.com/i.test(origin.stdout)) return "same";
    const name = await port.repo(repo);
    if (!name.ok) return "retry";
    let branch = task.deliveryBranch!;
    const commit = task.deliveryCommit!;
    const current = await port.openPullRequest(repo, name.value, branch);
    if (!current.ok) return "retry";
    const olds: number[] = [];
    for (const past of (task.pastDeliveryBranches ?? []).filter((b) => b !== branch).slice(-3)) {
      const found = await port.openPullRequest(repo, name.value, past);
      if (!found.ok) return "retry";
      if (found.value) olds.push(found.value.number);
    }
    const stale = !!current.value?.headRefOid && !sameCommit(current.value.headRefOid, commit);
    if (!stale && olds.length === 0) return "same";

    const pushed = await port.push(repo, commit, branch);
    if (!pushed.ok) return "retry";
    if (pushed.value === "non-fast-forward") {
      // Commits on origin that the delivery does not have: a person's push is theirs to keep.
      const ahead = current.value?.headRefOid ? await port.contains(repo, commit, current.value.headRefOid) : null;
      if (!current.value || !ahead?.ok) return "retry";
      if (ahead.value) return "same";
      const fresh = `${branch.replace(/-r\d+$/, "")}-${commit.slice(0, 7)}`;
      const again = await port.push(repo, commit, fresh);
      if (!again.ok || again.value !== "pushed") return "retry";
      await git(repo, ["branch", "--force", fresh, commit]);
      await deps.switchBranch?.(task.id, fresh).catch(() => false);
      svc.setDeliveryBranch(task.id, fresh);
      orderBranch(db, task.id, branch, fresh);
      olds.push(current.value.number);
      branch = fresh;
    }
    if (olds.length === 0) return "moved";
    const made = await port.draftPullRequest(repo, name.value, branch, `${task.text} (card ${task.id.slice(0, 8)})`, "Replaces the earlier pull request of this card: its base was redone.");
    if (!made.ok) return "retry";
    for (const pr of olds.filter((n) => n !== made.value.number)) {
      const closed = await port.closePullRequest(repo, name.value, pr, `Superseded by #${made.value.number}.`);
      if (!closed.ok) return "retry";
    }
    say(task.id, `La PR #${made.value.number} porta la consegna nuova e sostituisce ${olds.map((n) => `#${n}`).join(", ")}.`); // allow-italian: user-facing board comment
    return "moved";
  }
}

