/**
 * THE CARD THAT NEEDS NO ONE LANDS ITSELF.
 *
 * `whoCloses` (shared/task-labels.ts) has said `conductor` since 11/08 for a
 * card labelled `invisibile` whose bar is green, and nothing ever executed it:
 * the chip on the card was the only reader. Measured on 08/11, 27 cards sat in
 * review, 2 of them with a green bar, and the board's owner was the only way out.
 *
 * This module is the verdict, pure and testable without a repo. The router runs
 * it after a delivery and lands the card when it says `ok`. Every refusal
 * carries a reason in English for the log; the card stays in review and a person
 * decides, which is the safe direction.
 *
 * The verdict keeps the five protections the old manual gesture gave (found in
 * the git history of the land, see docs/board-protocol.md section 8):
 *   1. code that never reached main        -> the land itself, which only closes
 *      a card once main re-read confirms the merge (not decided here);
 *   2. an agent still at work on the card  -> the land cuts the turn (not here);
 *   3. a land that realigns the branch and merges a commit other than the one
 *      measured                            -> `commitMeasured` below, and the
 *      land is asked not to realign (`DeliverySnapshot.noRealign`);
 *   4. a green card with a red e2e on main -> the bar must be the board's whole
 *      declared bar, and it is measured on the commit that will land;
 *   5. plans with no diff closing alone    -> a delivery commit is required.
 *
 * More, from the reviews of this very module:
 *   6. a text or an effect no label shows  -> `classifyDelivery(files)`: the label
 *      `invisibile` is "not under client/src", which also holds push
 *      notifications, Discord presence, the shell and the migrations;
 *   7. a partial delivery or a spoken word -> a card with a dispatch error, or
 *      with a person's comment after it entered review, is a person's to close;
 *   8. a verdict that outlives its facts    -> card, files and turns are read
 *      again at every beat of the wait AND, inside the repo's queue, a moment
 *      before the merge itself (`recheck`, asked as `DeliverySnapshot.beforeMerge`),
 *      because the wait lasts hours and the queue and the fetch minutes.
 *   9. what only a person can judge stays a person's, named by place
 *      (`personPlace`): the interface, the public site, what reaches people,
 *      security and money, the dependency set, and the judge itself. Until
 *      14/11/2026 the net was the other way round (only text and tests landed
 *      alone, after 242 server files had slipped through a list of words); the
 *      owner's rule of 09/11 turned it: technical cards close themselves, with
 *      the whole bar green on the commit that lands.
 */
import type { AutoMergeIntent, StepOwners } from "../../shared/step-owners";
import { autoLandedNote } from "../../shared/person-copy";
import { createLandStall, type StallRound } from "./land-stall";
import { agentAskInThread, askNeedsPerson, type PersonPath } from "../../shared/workflow";
import { whoCloses } from "../../shared/task-labels";
import { commentAuthorLabel } from "../../shared/comment-author";
import { isHeldByBounceCap } from "./tasks/review-bounce";
import { isCiEvidenceCheck, isPersonSpeech, isThreadSpeech, type CheckRun } from "../../shared/board";

/** What the verdict reads off the card, and nothing else. */
export interface AutoLandCard {
  status: string;
  archived?: boolean;
  labels: ReadonlyArray<{ label: string }>;
  /**
   * Per-card override of the board's switch (`board` is the default, follow
   * it). `yes` lands even with the board's switch off, as long as the board
   * declares its own bar; `no` stays in review even with the switch on. Either
   * way everything below (the `invisibile` label, the whole bar green,
   * `classifyDelivery`'s file-based reading in `decide()`) still applies —
   * this only replaces the one line that reads the board's switch.
   */
  autoMergeIntent?: AutoMergeIntent;
  /** Who does each step, in force on this card (KANBAN-RECON-03); absent = nobody chose anything. */
  owners?: StepOwners;
  /** A person took the card. */
  held?: boolean;
  /** The commit a person marked as reviewed (`review = person`). */
  personReviewOk?: string | null;
  /** `conflict = ai_ask` and the AI resolved one: a person says yes before it lands. */
  conflictAsked?: boolean;
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  checksCommit: string | null;
  checks: ReadonlyArray<Pick<CheckRun, "ok"> & Partial<Pick<CheckRun, "cmd" | "skipped">>> | null;
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  humanAsk?: string | null;
  /** Holds the question line of the bounce cap (`tasks/review-bounce.ts`). */
  description?: string | null;
  /** The class the question was asked under (`shared/ask-class.ts`). */
  humanAskClass?: string | null;
  /** A run that ended on an error (a quota stop with half a commit): never a clean delivery. */
  dispatchError?: string | null;
  /** When the card entered review; a person's comment after it is read as a word on THIS delivery. */
  reviewAt?: string | null;
  /** Direct steps still open: closing the parent would leave them unreachable. */
  subtaskCount?: number;
  subtaskDoneCount?: number;
}

export interface AutoLandBoard {
  /** The board's "merge on Done" switch. */
  autoMerge: boolean;
  /** How many commands the board declares in its bar. */
  declaredChecks: number;
  /**
   * The board runs the scheduled review (`scheduled-review.ts`): no card lands alone without that
   * review's own row in the bar, naming the commit, and a technical card needs no `invisibile` label.
   */
  scheduledReview?: boolean;
  /**
   * An automatic merge needs a positive verdict from a reviewer that is not the author, on the
   * commit that lands (a person's "reviewed" stands in when `review = person`).
   */
  requireVerdict?: boolean;
}

/** The bar row the scheduled review writes for the commit it judged fit to land. */
/**
 * The one reason `autoLandVerdict` gives for a bar that measured a commit the
 * card no longer delivers: `tryLand` matches on it to write the stale-checks
 * note a human-intent card already gets (`stale-checks-note.ts`), so the
 * auto-land path is not mute about the same stuck state (card a9093b8e, giro 4).
 */
export const STALE_CHECKS_REASON = "the bar measured another commit than the delivered one";

export const SCHEDULED_REVIEW_PREFIX = "scheduled-review:";
export const scheduledReviewCmd = (commit: string): string => `${SCHEDULED_REVIEW_PREFIX}${commit.slice(0, 8).toLowerCase()}`;

export interface AutoLandComment {
  author?: string | null;
  content: string;
  kind?: string | null;
  createdAt?: string | null;
  quiet?: boolean | null;
}

type AutoLandVerdict = { ok: true } | { ok: false; reason: string };

/** Same commit, whether one side is abbreviated or not. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? "").trim().toLowerCase();
  const y = (b ?? "").trim().toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}

export function autoLandVerdict(
  card: AutoLandCard,
  board: AutoLandBoard,
  thread: ReadonlyArray<AutoLandComment>,
  /** An independent reviewer's delegated sight-ok stands (the board's switch is on): the card needs no `invisibile` label. */
  delegated = false,
): AutoLandVerdict {
  const no = (reason: string): AutoLandVerdict => ({ ok: false, reason });
  if (card.status !== "review" || card.archived) return no("the card is not in review");
  if (card.held) return no("a person took the card");
  const intent = card.autoMergeIntent ?? "board";
  if (intent === "no") return no("the card's own auto-merge intent is off");
  const o = card.owners;
  if (intent === "ai_ask" || o?.approval === "ai_ask") return no("the approval asks a person after the AI's verdict");
  if (o?.approval === "person") return no("the approval is a person's");
  if (o?.work === "ai_ask" || o?.review === "ai_ask") return no("the AI's work waits for a person's yes");
  if (card.conflictAsked) return no("the AI resolved a conflict and asks a person before landing");
  const personReviewed = !!card.personReviewOk && sameCommit(card.personReviewOk, card.deliveryCommit);
  if (o?.review === "person" && !personReviewed) return no("the review is a person's and they have not cleared this commit");
  if (intent === "board" && !board.autoMerge) return no("the board's automatic merge is off");
  // A board with no bar has nothing that could be green: `null` is not a pass.
  if (board.declaredChecks < 1) return no("the board declares no bar");
  const labels = card.labels.map((l) => l.label);
  if (board.scheduledReview) {
    // The review's own judgement stands in for the label: only a card a person must see is excluded.
    if ((labels.includes("visibile") && !delegated) || card.checksState !== "pass") return no("the card is visible or its bar is not green");
  } else if (delegated) {
    if (card.checksState !== "pass") return no("the bar is not green");
  } else if (whoCloses(labels, card.checksState) !== "conductor") return no("the card is not invisible with a green bar");
  // "Whole": every command the board declares has a row, and every row is ok. The review's row is not a declared one.
  const all = card.checks ?? [];
  const runs = all.filter((r) => !(r.cmd ?? "").startsWith(SCHEDULED_REVIEW_PREFIX));
  if (runs.length < board.declaredChecks || !all.every((r) => r.ok)) return no("the bar is not green in full");
  // A "yes" on a board whose switch is off needs the board's own CI: at least one green, measured `github-ci:` row (a skipped row measured nothing).
  if (intent === "yes" && !board.autoMerge && !all.some((r) => isCiEvidenceCheck({ cmd: r.cmd ?? "" }) && r.ok && !r.skipped)) {
    return no("the board has no green CI row of its own");
  }
  if (!card.deliveryBranch || !card.deliveryCommit) return no("the delivery has no branch and commit of its own");
  if (board.scheduledReview && !all.some((r) => r.cmd === scheduledReviewCmd(card.deliveryCommit!) && r.ok)) {
    return no("the scheduled review has not cleared this commit");
  }
  // The bar must describe what is about to land, not an earlier round.
  if (!sameCommit(card.checksCommit, card.deliveryCommit)) return no(STALE_CHECKS_REASON);
  // Author and judge are never the same: without an independent verdict on THIS commit nothing merges by itself.
  if (board.requireVerdict && !delegated && !(o?.review === "person" && personReviewed)
    && !all.some((r) => r.cmd === scheduledReviewCmd(card.deliveryCommit!) && r.ok)) {
    return no("no independent review has cleared this commit");
  }
  // Only a question that belongs to a person (copy to see, money, public, real people, irreversible)
  // holds the land. "ok?" and a technical choice do not: the system takes it (`askNeedsPerson`, shared/workflow.ts).
  if (askNeedsPerson(card.humanAsk ?? "", card.humanAskClass)) return no("the card asks the person something");
  if (isHeldByBounceCap(card.description)) return no("the bounce cap left the card waiting for a person");
  if ((card.dispatchError ?? "").trim()) return no("the run ended on an error: the delivery may be partial");
  if (personSpokeSinceReview(card.reviewAt ?? null, thread)) return no("a person wrote on the card after it entered review");
  if (agentAskInThread(thread)) return no("the agent's last word is a question");
  if ((card.subtaskCount ?? 0) > (card.subtaskDoneCount ?? 0)) return no("the card still has open steps");
  return { ok: true };
}

/**
 * A person's word on the card since it entered review ("do not land", a
 * question, an "ok, but"): whoever wrote it is waiting for an answer, not for a
 * merge. A `quiet` note is the one gesture that says "not addressed to the agent".
 * With no review stamp, only a person speaking LAST counts.
 */
export function personSpokeSinceReview(reviewAt: string | null, thread: ReadonlyArray<AutoLandComment>): boolean {
  const byPerson = isPersonSpeech;
  if (reviewAt) return thread.some((c) => byPerson(c) && !!c.createdAt && c.createdAt >= reviewAt);
  for (let i = thread.length - 1; i >= 0; i--) {
    const c = thread[i]!;
    if (!isThreadSpeech(c)) continue;
    const who = commentAuthorLabel(c.author).kind;
    if (who === "system" || who === "dispatcher" || who === "verifier") continue;
    return byPerson(c);
  }
  return false;
}

/**
 * WHAT MAY LAND WITH NO ONE LOOKING: everything technical, by PLACE.
 *
 * Until 14/11/2026 only text and tests landed alone, and every line of
 * server code waited for a person: 104 cards closed by hand in two weeks, a
 * median of 4.8 hours each in review. The rule is the other way round:
 * technical cards close themselves; a person looks only at what only a person
 * can judge. The list below is the GENERIC part, true of any repository:
 *
 *   - what a person SEES: interface files by kind (`.tsx`, `.vue`, `.css`...),
 *     the README and the licence;
 *   - what REACHES a person or a third party: push, presence, notifications,
 *     mail, channels, voice, shares and guests;
 *   - SECURITY and MONEY: auth, tokens, secrets, the environment an agent runs
 *     in, licences, billing and prices, and the dependency set (manifests and
 *     lockfiles: installing a package is running its code);
 *   - THE JUDGE: the CI configuration and snapshots. An agent that edits its
 *     own judge would sign its own release.
 *
 * What is specific to ONE repository (its interface folder, its release
 * scripts, the files of its own judge) is the board's, in its workflow rules
 * (`shared/workflow.ts` `PersonPath`, the board settings panel): Topics is for
 * anyone, and a list of one project's files here would bind every board to it.
 *
 * Migrations land alone: they are code like any other, and a database with
 * backups undoes a bad one by a restore.
 */
const GENERIC_PERSON_PLACES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\/)node_modules\//, "dependencies"],
  [/\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html)$/i, "interface"],
  [/^(README|LICENSE|PRIVACY|SECURITY|THIRD-PARTY-NOTICES)(\.|$)/i, "public text"],
  [/(^|\/)\.gitattributes$/, "the judge"],
  [/(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$/i, "release or infrastructure"],
  [/(^|\/)[^/]*(push|presence|discord|notif|mail|channel|voice|whatsapp|telegram|share(?!d(\/|$))|guest)[^/]*(\/|$)/i, "reaches a person"],
  [/(^|\/)[^/]*(auth(?!or)|token|secret|crypt|creds?(\b|_|-|\.)|credential|permission|sandbox|relay|agent-env|child-env|licen[cs]|licenza|billing|stripe|pricing)[^/]*(\/|$)/i, "security or money"],
  [/(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bunfig\.toml|Cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Gemfile(\.lock)?|composer\.(json|lock))$/, "dependencies or runner"],
  [/^(\.github|\.gitlab|\.circleci|\.buildkite)\//, "the judge"],
  [/(^|\/)(\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml)$/, "the judge"],
  [/(^|\/)(__snapshots__|[^/]*-snapshots)\/|\.snap$/, "the judge"],
];

const TEST_FILE = /\.(test|spec)\.[jt]sx?$/;

/** A board's paths, compiled once per list (the same array object comes back from one read). */
const compiled = new WeakMap<readonly PersonPath[], ReadonlyArray<readonly [InstanceType<typeof Bun.Glob>, string]>>();
function boardGlobs(extra: readonly PersonPath[]): ReadonlyArray<readonly [InstanceType<typeof Bun.Glob>, string]> {
  let g = compiled.get(extra);
  if (!g) {
    g = extra.map((p) => [new Bun.Glob(p.pattern), p.why] as const);
    compiled.set(extra, g);
  }
  return g;
}

/**
 * Why a file is a person's to look at, or `null` when it may land with no one
 * looking. `extra` = the board's own paths (`WorkflowRules.personPaths`).
 */
export function personPlace(path: string, extra: readonly PersonPath[] = []): string | null {
  // A test is a test wherever it lives, except inside the CI configuration itself.
  if (TEST_FILE.test(path) && !/^(\.github|\.gitlab|\.circleci|\.buildkite)\//.test(path)) return null;
  for (const [re, why] of GENERIC_PERSON_PLACES) if (re.test(path)) return why;
  for (const [glob, why] of boardGlobs(extra)) if (glob.match(path)) return why;
  return null;
}

export function mayLandAloneByPlace(path: string, extra: readonly PersonPath[] = []): boolean {
  return personPlace(path, extra) === null;
}

/** Who must look at a delivery: no one (`alone`) or a person. */
export type DeliveryTier = "alone" | "person";

export interface DeliveryReading {
  tier: DeliveryTier;
  /** The files that make it a person's (the first three are enough to say why). */
  files: string[];
}

/**
 * One file in a person's place makes the whole delivery a person's.
 * `judged` are the files that the bar's own configuration names; they are never
 * "alone", whatever their folder.
 */
export function classifyDelivery(files: readonly string[], judged: ReadonlySet<string> = new Set(), extra: readonly PersonPath[] = []): DeliveryReading {
  const person = files.filter((f) => !mayLandAloneByPlace(f, extra) || judged.has(f));
  return person.length > 0 ? { tier: "person", files: person } : { tier: "alone", files: [] };
}

/** Does a diff reload the live server when it lands? Conservative: `shared/` counts. */
export function touchesServer(files: readonly string[] | null): boolean {
  // `null` = unknown, and the careful reading of unknown is "it does".
  if (files === null) return true;
  return files.some((f) => f.startsWith("server/") || f === "server.ts" || f.startsWith("shared/"));
}

/** What the runner needs from the router; every name is the router's own door. */
interface AutoLanderDeps {
  read(taskId: string, projectId: string): { task: AutoLandCard & { id: string; projectId: string }; comments: ReadonlyArray<AutoLandComment> } | undefined;
  board(projectId: string): AutoLandBoard;
  /**
   * Queue the land (the router's `enqueueLand`), asking it NOT to realign the branch.
   * `recheck` is the verdict again, to be run INSIDE the repo's queue a moment
   * before the merge (the router hands it to `tryMerge` as `beforeMerge`). It is
   * told the commit about to be merged, and answers a reason to stop, or `null`:
   * it only says yes for the very commit this land was offered with, if the
   * verdict, the paths and the open turns still allow it.
   */
  land(projectId: string, taskId: string, recheck: (commit: string | null) => Promise<string | null>): unknown;
  note(taskId: string, text: string): void;
  /**
   * The card note `returnToCiPhase` writes for a `landIntent: "human"` card
   * stuck on `STALE_CHECKS_REASON` (`stale-checks-note.ts`). Auto-land hits the
   * exact same stuck state for `landIntent: "auto"`, which used to only reach
   * the server log: a card never says why it sits in review (card a9093b8e, giro 4).
   */
  noteStaleChecks?(taskId: string, checksCommit: string | null, deliveryCommit: string): void;
  /**
   * What the delivery changes on `commit`, the exact commit the land would merge
   * (net of main, nothing left out); `null` = unknown, and a land that does not
   * know what it changes does not happen.
   */
  files?: (taskId: string, commit: string) => Promise<string[] | null>;
  /**
   * The CURRENT head of the delivered branch: a verdict and a green bar speak of one commit only.
   * `undefined` = this installation cannot ask; `null` = asked and could not read (no land).
   */
  head?: (taskId: string) => Promise<string | null | undefined>;
  /** This commit passed the card's own rules but touches what a person must look at. */
  leftToPerson?: (taskId: string, commit: string) => void;
  /** The branch moved past the delivery: read the delivery again, so the new head is measured and reviewed. */
  headMoved?: (taskId: string) => void;
  /**
   * Which of `files` (as of `commit`) are NAMED by what runs or judges the bar:
   * `bunfig.toml`, `scripts/`, `package.json`, `.github/`. A test file that the
   * bar's preload loads is the bar, not a test. `null` = unknown, and a land that
   * cannot tell does not happen.
   */
  referenced?: (taskId: string, commit: string, files: string[]) => Promise<string[] | null>;
  /**
   * Agent and chat turns open right now on this server (the restart gate's own
   * count). `insideLand`: asked from within the land itself, whose own slot in the
   * queue is not a turn to wait for.
   */
  liveTurns?: (opts?: { insideLand?: boolean }) => number | Promise<number>;
  /**
   * Is the CARD'S OWN agent still in a turn? Landing cuts that turn
   * (`cutLiveTurn`), and an agent moves its card to review in the middle of a
   * turn: a question it writes right after would be cut before anyone read it.
   */
  cardTurnLive?: (taskId: string) => boolean;
  /** Does the card carry a delegated sight-ok (switch on, independent reviewer, CI green, proofs)? Absent = no. */
  sightDelegated?: (taskId: string, projectId: string) => boolean;
  /** The board's own paths a person must look at (its workflow rules); absent = the generic list only. */
  personPaths?: (projectId: string) => readonly PersonPath[];
  /** Does a server diff of this card wait for ZERO open turns? Absent = yes. */
  waitsForTurns?: (taskId: string) => boolean;
  pollMs?: number;
  maxWaitMs?: number;
  log?: (line: string) => void;
  /** Lands in a row stopped on an unrefreshable base before the card goes to a person. Default 3. */
  maxStaleBase?: number;
}

type AutoLandOutcome = "queued" | "waiting" | "refused";

/** Everything the land rests on, read at one moment: the card, its board, and the paths OF THE COMMIT it names. */
type Decision = { ok: true; files: string[]; commit: string } | { ok: false; reason: string };

/**
 * Lands the card when the verdict allows it. A diff that reloads the live
 * server waits for ZERO open turns first: the land runs in the checkout the
 * server runs from, and the watcher reloads on the merge, which cuts every turn
 * in flight (task-automerge.ts, "the shared checkout is ALREADY on main").
 * The wait is a timer in this process: a reload loses it, which is why the
 * router also offers `sweep` and the host calls it after a boot.
 *
 * THE VERDICT IS NOT A PHOTOGRAPH. The wait lasts up to three hours and the
 * land queue minutes, and in that time the card can move to a newer commit
 * with other paths, be archived, or get a question. So the whole decision
 * (`decide`: card, bar, board, paths) is taken again at every beat,
 * and once more, with the open turns, right before the merge.
 */
export function createAutoLander(deps: AutoLanderDeps) {
  const waiting = new Set<string>();
  /** Cards between "the verdict said yes" and "the land is queued": a second ask in that gap is the same ask. */
  const askInFlight = new Set<string>();
  /**
   * The commit already handed to the land queue, per card. A land that comes
   * back `skipped` leaves the card in review with a green bar, so the verdict
   * would say yes again at every sweep: one land per ten minutes, forever, for
   * a refusal that cannot change until the branch does. A land STOPPED by its own
   * recheck forgets it: that stop is the verdict changing, which the next ask
   * reads for itself.
   */
  const attempted = new Map<string, string>();
  const log = deps.log ?? (() => undefined);
  const pollMs = deps.pollMs ?? 15_000;
  const maxWaitMs = deps.maxWaitMs ?? 3 * 60 * 60_000;

  /** The card as it is now and the verdict on it, in one snapshot (`got` and `board` are set when it could be read). */
  function readVerdict(projectId: string, taskId: string): { delegated?: boolean; verdict: AutoLandVerdict; commit: string; checksCommit: string | null } {
    let got: ReturnType<AutoLanderDeps["read"]>;
    let board: AutoLandBoard;
    try { got = deps.read(taskId, projectId); board = deps.board(projectId); }
    // Unreadable settings must not land "because we did not know".
    catch { return { verdict: { ok: false, reason: "the card or its board could not be read" }, commit: "", checksCommit: null }; }
    if (!got) return { verdict: { ok: false, reason: "the card is gone" }, commit: "", checksCommit: null };
    const delegated = (() => { try { return deps.sightDelegated?.(taskId, projectId) ?? false; } catch { return false; } })();
    const verdict = autoLandVerdict(got.task, board, got.comments, delegated);
    return { delegated, verdict, commit: got.task.deliveryCommit ?? "", checksCommit: got.task.checksCommit ?? null };
  }

  /**
   * The verdict plus the paths of the delivery, both about ONE commit: the one
   * the card names in the same snapshot as the bar. `expected` is the commit a
   * queued land was offered with; a card that has moved to another one is no
   * longer the land that was asked for, even if the new commit would pass.
   */
  async function decide(projectId: string, taskId: string, expected?: string): Promise<Decision> {
    const { verdict, commit, delegated } = readVerdict(projectId, taskId);
    if (!verdict.ok) return verdict;
    if (expected !== undefined && !sameCommit(expected, commit)) {
      return { ok: false, reason: `the card moved to another commit (${expected.slice(0, 8)} -> ${commit.slice(0, 8)}): it starts again from the new one` };
    }
    if (deps.head) {
      let head: string | null | undefined;
      try { head = await deps.head(taskId); } catch { head = null; }
      if (head === null) return { ok: false, reason: "the head of the branch could not be read" };
      if (head !== undefined && !sameCommit(head, commit)) {
        deps.headMoved?.(taskId);
        return { ok: false, reason: `the branch has a new head (${head.slice(0, 8)}) with no verdict and no checks of its own` };
      }
    }
    let files: string[] | null = null;
    try { files = deps.files ? await deps.files(taskId, commit) : null; } catch { files = null; }
    // A land that cannot say what it changes does not happen: the paths are the only reading of "a person must look".
    if (files === null) return { ok: false, reason: "the files of the delivery could not be read" };
    // Which of the test and document files the bar's own configuration names: those are the judge, not tests.
    let extra: readonly PersonPath[] = [];
    try { extra = deps.personPaths?.(projectId) ?? []; } catch { return { ok: false, reason: "the board's paths a person must look at could not be read" }; }
    const candidates = files.filter((f) => mayLandAloneByPlace(f, extra));
    let judged = new Set<string>();
    if (candidates.length > 0) {
      let named: string[] | null = null;
      try { named = deps.referenced ? await deps.referenced(taskId, commit, candidates) : null; } catch { named = null; }
      if (named === null) return { ok: false, reason: "what the bar's configuration names could not be read" };
      judged = new Set(named);
    }
    const reading = classifyDelivery(files, judged, extra);
    // A delegated sight-ok lifts ONLY the interface place: security, money, the judge and the rest stay a person's.
    const onlyInterface = reading.files.every((f) => personPlace(f, extra) === "interface" && !judged.has(f));
    if (reading.tier === "person" && !(delegated && onlyInterface)) {
      try { deps.leftToPerson?.(taskId, commit); } catch { /* a trace, not a gate */ }
      return { ok: false, reason: `the delivery touches what a person must look at (${reading.files.slice(0, 3).join(", ")})` };
    }
    return { ok: true, files, commit };
  }

  /**
   * The card's own turn must be over whatever the diff (landing cuts it); a server
   * diff also waits for ZERO open turns. `insideLand`: asked from within the land
   * itself, which must not wait for its own slot in the queue.
   */
  async function mustWait(taskId: string, files: readonly string[], how: { insideLand?: boolean } = {}): Promise<boolean> {
    if (deps.cardTurnLive?.(taskId) ?? false) return true;
    if (!touchesServer(files) || !deps.liveTurns) return false;
    if (deps.waitsForTurns && !deps.waitsForTurns(taskId)) return false;
    try { return (await deps.liveTurns(how.insideLand ? { insideLand: true } : undefined)) > 0; } catch { return true; }
  }

  /** `commit` is the one the decision was taken on: the land is offered for it and for no other. */
  function landNow(projectId: string, taskId: string, commit: string): void {
    attempted.set(taskId, commit);
    // Run INSIDE the repo's queue, a moment before the merge, with the commit about
    // to be merged. The note is written only if the decision still holds on THIS
    // commit: "landed alone" must not stand above a refusal. The decision includes
    // the open turns, read again: the wait that ended minutes ago is not a fact now.
    const recheck = async (toMerge: string | null): Promise<string | null> => {
      const stop = (why: string): string => { attempted.delete(taskId); return why; };
      if (!sameCommit(toMerge, commit)) {
        return stop(`the land to merge (${(toMerge ?? "none").slice(0, 8)}) is another commit than the one it was offered with (${commit.slice(0, 8)})`);
      }
      const d = await decide(projectId, taskId, commit);
      if (!d.ok) return stop(d.reason);
      if (await mustWait(taskId, d.files, { insideLand: true })) {
        return stop("an agent turn is open, and landing would cut it: the land waits for the next round");
      }
      try {
        deps.note(
          taskId,
          autoLandedNote(),
        );
      } catch (err) { log(`[auto-land] nota non scritta per ${taskId}: ${String(err)}`); }
      return null;
    };
    deps.land(projectId, taskId, recheck);
  }

  /** `quiet`: the periodic sweep asks about the same refused cards every round, and says nothing about them. */
  async function tryLand(projectId: string, taskId: string, how: { quiet?: boolean } = {}): Promise<AutoLandOutcome> {
    const refuse = (why: string): AutoLandOutcome => {
      if (!how.quiet) log(`[auto-land] ${taskId.slice(0, 8)} resta in review: ${why}`);
      return "refused";
    };
    const first = readVerdict(projectId, taskId);
    if (!first.verdict.ok) {
      if (first.verdict.reason === STALE_CHECKS_REASON) {
        try { deps.noteStaleChecks?.(taskId, first.checksCommit, first.commit); } catch { /* a trace, not a gate */ }
      }
      return refuse(first.verdict.reason);
    }
    if (waiting.has(taskId) || askInFlight.has(taskId)) return "waiting";
    if (attempted.get(taskId) === first.commit) return refuse("this commit was already offered to the land");
    askInFlight.add(taskId);
    try {
      const d = await decide(projectId, taskId);
      if (!d.ok) return refuse(d.reason);
      if (!(await mustWait(taskId, d.files))) {
        landNow(projectId, taskId, d.commit);
        return "queued";
      }
      waiting.add(taskId);
      const startedAt = Date.now();
      let beating = false;
      const timer = setInterval(() => {
        if (beating) return;
        beating = true;
        // Asked again at every beat, paths included: the card may have moved to a
        // newer commit, been closed or archived, or the agent may have asked something.
        void (async () => {
          try {
            const again = await decide(projectId, taskId);
            const expired = Date.now() - startedAt > maxWaitMs;
            if (!again.ok || expired) {
              clearInterval(timer); waiting.delete(taskId);
              log(`[auto-land] ${taskId.slice(0, 8)} non atterra piu': ${again.ok ? "attesa dei turni scaduta" : again.reason}`);
              return;
            }
            if (await mustWait(taskId, again.files)) return;
            clearInterval(timer); waiting.delete(taskId);
            landNow(projectId, taskId, again.commit);
          } catch (err) {
            log(`[auto-land] ${taskId.slice(0, 8)} battito fallito, riprovo: ${String(err)}`);
          } finally {
            beating = false;
          }
        })();
      }, pollMs);
      (timer as { unref?: () => void }).unref?.();
      return "waiting";
    } finally {
      askInFlight.delete(taskId);
    }
  }

  /** Cards no longer in review start clean: a card sent back and delivered again at the same commit is asked again. */
  function forgetExcept(inReview: ReadonlySet<string>): void {
    for (const id of [...attempted.keys()]) if (!inReview.has(id)) attempted.delete(id);
    staleBase.keepOnly(inReview);
  }

  /** Lands in a row stopped because this machine could not fetch `origin/<main>` (`base-unrefreshed`): see `land-stall.ts`. */
  const staleBase = createLandStall({ maxRounds: deps.maxStaleBase ?? 3 });

  /** A stale-base round: on retry the offer is forgotten so the next sweep asks again; on give-up it stays. */
  function staleBaseRound(taskId: string, stale: boolean, now = Date.now()): StallRound {
    const r = staleBase.round(taskId, stale, now);
    if (stale && r.retry) forget(taskId);
    return r;
  }

  /** A land that is waiting on GitHub's own verdict is not a refusal: the commit may be offered again. */
  function forget(taskId: string): void { attempted.delete(taskId); }

  return { tryLand, forgetExcept, forget, staleBaseRound, isWaiting: (taskId: string) => waiting.has(taskId) };
}
