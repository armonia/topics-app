// Auto-merge a task's worktree branch into its project's main checkout on approve.
//
// Opt-in per board (board_settings.dispatch_auto_merge, default OFF). The review
// route calls tryMerge() after a human approves (review → done). Philosophy:
// programmatic when it's a CLEAN merge (the common case for short-lived task
// branches — zero AI, zero tokens), AI only when there's a real CONFLICT to
// resolve (handed back to the task's own agent, which has the context of what it
// changed).
//
// Git safety (deliberate):
//   • NEVER touch a dirty working tree — a concurrent human/agent session may have
//     uncommitted WIP in the shared main checkout. We refuse (skip) rather than
//     stash someone else's work or fold it into a merge commit.
//   • NEVER merge INTO the shared checkout when it isn't on `main`. Its HEAD is a
//     dev branch — a session is working there. Instead we land in a SEPARATE,
//     throwaway worktree pinned to `main`: the shared `main` ref advances (git
//     worktrees share one object DB + refs) while the dev branch is left untouched.
//     This is the whole point — a single checkout used to serve both the running
//     server AND live dev sessions no longer makes a land fail (or force someone's
//     branch to move) just because a session is parked on a feature branch.
//   • NO push HERE. The route pushes `main` right after a CONFIRMED land,
//     fast-forward only (`main-on-origin.ts`): the "release pipeline" this line
//     used to defer to never existed, and 18 lands sat unpushed on 10/11/2026.
//   • The BASE is `origin/main`, not the local `main`: the land fetches it first
//     (bounded, `fetchRemoteBase`), measures the branch against it and merges it
//     into the landing checkout BEFORE the branch. Local `main` stays where the
//     result lands (and what "Publish" later pushes), but it no longer decides
//     what counts as published: on 21/10 it was 646 commits behind.
//   • On any non-zero merge we `merge --abort`, so main is never left mid-conflict.
//   • Serialized per repo path, so two approvals on the same project can't race.

import { addedAfterDeliveryNote, deliveryNotOnBranchNote } from "../../shared/person-copy";
import { isOwnGitRoot } from "../lib/git-own-root";
import { join } from "path";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { REALIGN_GATES_INSTRUCTION, runStaticGates, type StaticGateVerdict } from "./task-automerge-gates";
import { undoLandMerge } from "./land-merge-undo";
import { worktreeHasNoGit, worktreeRegistrationLost } from "./worktree-registration";
import { carriedBranch, isPlainBranchName, UNPLANTED_DELIVERY_COMMIT } from "./branch-on-origin";
import { findOrResignViolations } from "./land-attribution-gate";
import { commitIsIn, countOwnCommits, excludeStdin, otherLocalBranches, type GitRunEnv } from "./own-commits";
import { lastLook } from "./landing-last-look";
import {
  ATTRIBUTION_INSTRUCTION, REBASE_INSTRUCTION, DUPLICATE_ID_INSTRUCTION, EJECTED_INSTRUCTION, MIGRATION_COLLISION_INSTRUCTION, SPEC_ID_COLLISION_INSTRUCTION,
} from "./land-instructions";
import { branchContentIsOnMain, branchContentWasOnMain, commitStatusFromRepo } from "./branch-status";
import { landedMergeRange } from "./task-diff-range";
import { resolveLandingBaseFresh } from "./worktree-base-ref";
import { scratchDir, scratchId } from "./worktree-scratch";
import { migrationNumberCollision, specIdCollision } from "./realign-collisions";
import { repairManifestOrder } from "./migrations-manifest-order";
import { runGit } from "../lib/run-git";
import { githubPort, type GithubPort, type Got, type QueuedPullRequest } from "./ci-evidence";
import { fetchMergedPullRequests, mergedPullRequestCarries } from "./merged-pr-proof";
import { takenBackOnMain } from "./work-on-main";
import { contentProof, type OnMainProof } from "./task-landing-content-proof";
import { mergeQueueHold, readCardPullRequest, type CardPullRequestReader, type EjectionPorts, type Rearm } from "./card-pull-request";
import { landViaPullRequest, MERGE_GROUP_RED_INSTRUCTION, requeueNote } from "./land-via-pull-request";
import { discardWorktree } from "../lib/worktree-discard";
import { advanceLiveCheckout, photographWork, precheckLiveCheckout, type AdvanceResult } from "./land-carry";
import { mergeMessageRefused, neutralizeRefusedMergeMessage } from "./land-prepush-message";
import { missingPackageManager, runScriptArgv } from "../lib/project-scripts";
import { applyRenumber, isAmbiguousPlan, isRenumberPlan, planDuplicateIds, rewriteIdReferences } from "../../shared/spec-duplicate-ids";
import { makeSerialQueue } from "../lib/serial-queue";
import { bundleBreakageReason } from "../lib/client-bundle";
import { SPAWN_TIMEOUT, runBounded } from "../lib/bounded-spawn";
import { realDirtPaths } from "./worktree-junk";

/** GitHub saying the pull request cannot merge because of a real conflict: the one refusal that stops the land. */
const GITHUB_CONFLICT = /conflict|not mergeable|merge conflict/i;

export type AutoMergeResult =
  | {
      status: "merged"; commit: string; branch: string; repoPath: string;
      /** Landing introduced files under client/ → the served bundle is stale until a rebuild. */
      touchedClient: boolean;
      /** Landing touched server code (server/ or server.ts) → live process needs a restart. */
      touchedServer: boolean;
      /** Landing touched desktop-tauri/ → the native shell needs a cargo rebuild + relaunch. */
      touchedNative: boolean;
      /**
       * The merge landed on `main` but the SHARED checkout (which the live server
       * runs from) is parked on another branch — so the landed code is on main yet
       * NOT running. The caller must say so loudly (and must NOT rebuild/relaunch
       * off the shared checkout, whose working tree is that other branch, not main).
       */
      landedNotLive: boolean;
      /** Branch the shared checkout is currently on (the live branch). */
      checkoutBranch: string;
      /**
       * Ciò che è stato pubblicato NON coincide con la consegna che il reviewer
       * ha approvato (ramo diverso, commit aggiunti dopo, commit di consegna
       * riscritto): frase pronta per il thread. `null` = pubblicato esattamente
       * lo scatto della consegna, non c'è niente da dire.
       */
      deliveryDrift: string | null;
      /**
       * Il ramo era INDIETRO su main e il land l'ha riallineato da se': frase
       * pronta per il thread. `null` = era gia' aggiornato, non c'e' niente da
       * dire. Chi legge deve sapere che sul ramo e' comparso un merge che non
       * ha fatto lui.
       */
      realigned: string | null;
    }
  | {
      status: "conflict"; branch: string;
      /** The pull request GitHub refuses to merge: the files that conflict with main (empty when git cannot tell). */
      conflictFiles?: string[];
      /** The local `git merge` of the land stopped on these files. */
      mergeConflictFiles?: string[];
      /**
       * Il conflitto e' nato RIPORTANDO main nel ramo, non pubblicando il ramo
       * su main: sono due lavori diversi per l'agente, e i file sono l'unica
       * cosa che gli dice dove guardare. Assente = conflitto del land.
       */
      realignConflict?: { behind: number; files: string[] };
    }
  | { status: "nothing"; branch: string; deliveryDrift?: string | null; onMain?: OnMainProof; emptyAgainstMain?: boolean; undoneOnMain?: boolean }
  | { status: "skipped"; reason: string; code?: LandSkipCode; /** A sentence for the card's thread even though nothing failed (a pull request put back in the merge queue). */ note?: string };

/** Why a land that could not read main closed nothing. */
export const WORK_UNCLEAR = "git non riesce a leggere se il lavoro consegnato è ancora su main"; // allow-italian: reason on the card

/**
 * PERCHÉ il land non ha atterrato niente. La frase (`reason`) è per l'umano; il
 * codice è per la macchina, e serve a una decisione sola: dove finisce la card.
 *
 * Senza di lui «non c'era un branch da landare» (la card è chiusa e va bene) e
 * «non so quali commit siano suoi» (la card è chiusa col codice FUORI da main)
 * erano la STESSA risposta — e la board le mostrava tutte e due in Done. Misurato
 * l'11/08 sulla card `2e6964cb`: il thread diceva «Land NON riuscito … il branch
 * NON è su main», lo stato diceva `done`, e il lavoro è sopravvissuto solo perché
 * qualcuno ha riletto il thread prima che il GC potasse il ramo.
 */
export type LandSkipCode =
  /** Niente worktree/branch: non c'era proprio niente da atterrare. L'unico che lascia la card chiusa. */
  | "no-branch"
  /** Git cannot say whether the delivered work is still on main: nothing is closed, the decision stays. */
  | "work-unclear"
  /** Il branch non esiste più o non è confrontabile con l'integrazione. */
  | "branch-missing"
  /** The integration branch exists neither locally nor on origin: nothing to compare the card with. Not the card's fault. */
  | "main-missing"
  /** La card DICHIARA un ramo, ma non si trova il checkout del suo progetto: il ramo resta fuori da main. */
  | "repo-unresolved"
  /** Non si sa QUALI commit siano della card: la sottrazione non ha risposto, o ha risposto vuoto. */
  | "unisolable"
  /** Si sa che il branch porta anche lavoro di un'altra sessione: non lo si pubblica. */
  | "foreign-commits"
  /** Il checkout condiviso ha WIP che il land non sa mettere al sicuro o muovere: non si fonde il lavoro non committato di nessuno. */
  | "dirty-checkout"
  /** A file the live checkout changed AND the merge changes do not merge together: the work is photographed in a ref, nothing moved. Not the card's conflict. */
  | "dirty-overlap"
  /** An untracked file of the live checkout sits where the card adds one: it would be overwritten. Not the card's conflict. */
  | "untracked-collision"
  /** Il worktree usa-e-getta su cui atterrare non si è potuto creare. */
  | "worktree-add-failed"
  /** `origin/main` does not merge into the local main (conflict): the local main's problem, not the card's. */
  | "base-diverged"
  /** The local merge exited non-zero with no unmerged file (a hook, an untracked file, a locked index). */
  | "merge-failed"
  /**
   * Il ramo è indietro su main e il riallineamento non si è potuto nemmeno
   * PROVARE (il worktree del ramo ha WIP, o non si è potuto crearne uno). Non è
   * un conflitto: nessuno ha ancora tentato una fusione.
   */
  | "realign-blocked"
  /** The automatic land found the branch behind `main` and refused to realign it (`DeliverySnapshot.noRealign`). */
  | "realign-needed"
  /** The realign merge made a tree a fast static gate rejects: the land stopped before pushing it (`staticGates`). */
  | "realign-gates-red"
  /** Same red, pre-review only: the merge stayed in the agent's live worktree. */
  | "realign-gates-red-kept"
  | "realign-gates-unmeasured"
  /** The realign merge brings two definitions of the same spec id, and which one is the branch's cannot be told. */
  | "realign-duplicate-id-ambiguous"
  /** The realign merge brings a branch migration that shares its number with one already on main. */
  | "realign-migration-collision"
  /** The branch adds a requirement id already taken on main or in an active change. */
  | "realign-spec-id-collision"
  /** The branch on origin holds commits this checkout does not have and the fetch could not bring them in. */
  | "branch-stale"
  /** The delivered commit is not in this checkout: the delivery never arrived here (a node bundle that failed to plant). */
  | "delivery-absent"
  /**
   * The automatic land would publish something other than the commit the bar
   * measured: the delivered branch is gone, its tip moved after the delivery, or
   * it carries commits of other cards that would be cherry-picked apart
   * (`DeliverySnapshot.noRealign`).
   */
  | "not-as-measured"
  /** The automatic land's own last look (`DeliverySnapshot.beforeMerge`) said no: nothing was merged. */
  | "auto-land-stopped"
  /** Landing through the branch's pull request failed (GitHub refused or never merged it): the reason is GitHub's, not a merge conflict. */
  | "pull-request-land-failed"
  /** The pull request checks are still running: auto-merge stays on and the land resumes at the verdict. */
  | "pull-request-waiting-ci"
  | "merge-group-red" // the merge queue threw the pull request out for a red job of the card's own (a gate, a test): back to the agent with job and log
  /** GitHub threw the pull request out of the merge queue for a red of the card's own: back to the agent with the job and its log. */
  | "merge-queue-ejected-red"
  /** A commit of the branch credits an assistant, or has an author other than the repo identity (LAND-13). */
  | "attribution"
  /** The fetch of `origin/<main>` failed: a stale copy cannot tell the branch's commits apart, so nothing is judged and the land is retried. */
  | "base-unrefreshed"
  /** The land found nothing to bring over, or no branch, while the delivered commit is not on main: nothing landed, so the card is not accepted. */
  | "not-on-main"
  /** Eccezione durante il land. */
  | "internal-error";

/** Cosa succede alla CARD quando il land non atterra. */
export interface LandFallout {
  /**
   * Dove finisce la card. `null` = resta chiusa, ed è legittimo: non c'era
   * niente da atterrare. Ogni altro codice la TOGLIE da Done, perché Done è
   * l'unica colonna che si guarda quando si tira una riga e una card lì dentro
   * col codice fuori da main è lavoro che nessuno cerca più.
   */
  status: "in_progress" | "review" | null;
  /**
   * La causa, destinata alla riga di STORICO (`statusReason`), non al solo
   * thread: il thread lo si legge aprendo la card, lo stato lo si vede dalla
   * board. Il guasto era esattamente questo — thread onesto, stato che diceva
   * il contrario.
   */
  reason: string;
  /**
   * L'istruzione con cui ri-svegliare l'agente. Presente solo dove è il RAMO a
   * essere sbagliato e quindi c'è qualcosa che l'agente può fare (rifare la
   * base sul main aggiornato). Assente = il guasto è dell'ospite (albero
   * sporco, worktree non creabile, git in errore): l'agente non può ripararlo,
   * e la card torna all'umano.
   */
  resume?: string;
}

/**
 * Dal perché-non-è-atterrato a dove-finisce-la-card. Pura, così la regola si
 * prova senza un repo e senza una board.
 *
 * Il conflitto aveva già la risposta giusta (torna all'agente); lo `skipped` no,
 * e trattava allo stesso modo l'unico caso innocuo e tutti quelli in cui il
 * codice resta fuori da main. Un codice sconosciuto (un `skipped` costruito
 * altrove, o uno nuovo aggiunto senza passare di qui) vale come fallito: sbaglia
 * verso il rimandare indietro una card, mai verso il chiuderla.
 */
export function landFallout(
  code: LandSkipCode | undefined,
  ctx: { deliveryCommit?: string | null; priorBranch?: string | null; reason?: string } = {},
): LandFallout {
  switch (code) {
    case "no-branch":
      return { status: null, reason: "" };
    // A branch that is gone with NOTHING ever delivered as code is the no-branch
    // case wearing a name: the card recorded a branch, the land found it equal
    // to main and reaped it, and the person then approved. Bouncing that card
    // to review makes a loop nobody can leave: on 2026-09-05 card 89a87bbf (an
    // analysis, report in the thread, branch identical to main) went
    // done -> land -> "branch-missing" -> review, and back, on every approval.
    // With a delivery commit recorded the missing branch stays a failure: that
    // is code that may have been lost, and the card must not close over it.
    // And so does a caller who did not LOOK (`deliveryCommit` undefined): the
    // acceptance is an explicit statement, never the default.
    case "branch-missing":
      // A card that carried its branch to another machine has code on it even
      // with no delivery commit recorded here: the remote run returns with both
      // delivery columns empty. Missing here AND on origin is a loss to look at,
      // never an acceptance (12/11, 17436204 and 403aad1f closed outside main).
      if (ctx.priorBranch?.trim()) {
        return { status: "review", reason: `il ramo \`${ctx.priorBranch.trim()}\` portato su un'altra macchina non si trova né qui né su origin` };
      }
      if (ctx.deliveryCommit === null) return { status: null, reason: "" };
      return { status: "review", reason: "il ramo consegnato non è più confrontabile con main" };
    case "unisolable":
      return { status: "in_progress", reason: "il land non ha saputo isolare i commit della card", resume: REBASE_INSTRUCTION };
    case "foreign-commits":
      return { status: "in_progress", reason: "il ramo porta anche commit di un'altra sessione", resume: REBASE_INSTRUCTION };
    case "attribution":
      return { status: "in_progress", reason: "un commit del ramo porta un'attribuzione non voluta", resume: ATTRIBUTION_INSTRUCTION };
    // Not the branch's fault and nothing the agent can fix: no resume.
    case "base-unrefreshed":
      return { status: "review", reason: "base non aggiornata: il fetch di origin/main non è riuscito, il ramo non è stato giudicato e il land si riprova" };
    case "repo-unresolved":
      return { status: "review", reason: "non si trova il checkout del progetto su cui atterrare il ramo consegnato" };
    case "dirty-checkout":
      return { status: "review", reason: "il checkout condiviso ha lavoro non committato" };
    case "dirty-overlap":
      return { status: "review", reason: "il checkout condiviso ha modifiche non committate a file che il land cambia e che non si fondono: il lavoro è salvato in un ref" };
    case "untracked-collision":
      return { status: "review", reason: "il checkout condiviso ha un file non tracciato dove la card ne aggiunge uno" };
    case "worktree-add-failed":
      return { status: "review", reason: "il worktree su cui atterrare non si è potuto creare" };
    case "merge-failed":
      return { status: "review", reason: "git non ha completato il merge, senza file in conflitto: il motivo è nel commento" };
    case "main-missing":
      return { status: "review", reason: "il ramo principale non esiste né in locale né su origin" };
    case "base-diverged":
      return { status: "review", reason: "origin/main non si fonde col main locale: va riconciliato a mano prima del land" };
    case "realign-blocked":
      return { status: "review", reason: "il ramo è indietro su main e il riallineamento non si è potuto provare" };
    case "realign-needed":
      return { status: "review", reason: "il ramo è indietro su main: l'atterraggio automatico non lo riallinea" };
    case "realign-gates-unmeasured": return { status: "review", reason: "i cancelli statici non hanno potuto misurare la fusione con main: niente è stato spinto" };
    case "realign-gates-red":
    case "realign-gates-red-kept":
      return { status: "in_progress", reason: "la fusione con main fa uscire rosso un cancello statico", resume: REALIGN_GATES_INSTRUCTION };
    case "branch-stale":
      return { status: "review", reason: "il ramo su origin ha commit che il checkout locale non ha" };
    case "delivery-absent":
      return { status: "review", reason: "il commit consegnato non è arrivato in questo checkout" };
    case "not-as-measured":
      return { status: "review", reason: "l'atterraggio automatico avrebbe pubblicato un commit diverso da quello misurato" };
    case "not-on-main":
      return { status: "review", reason: "il land non ha portato niente e il commit consegnato non è su main" };
    case "merge-group-red": return { status: "in_progress", reason: "la merge queue ha scartato la PR per un job rosso della card", resume: MERGE_GROUP_RED_INSTRUCTION };
    case "merge-queue-ejected-red":
      return { status: "in_progress", reason: "GitHub ha tolto la PR dalla merge queue per un job rosso del ramo", resume: `${EJECTED_INSTRUCTION}\n\n${ctx.reason ?? ""}`.trim() };
    case "pull-request-waiting-ci":
      return { status: "review", reason: "la CI della PR è ancora in corso: l'unione automatica resta accesa e il land si riprende al verdetto" };
    case "auto-land-stopped":
      return { status: "review", reason: "l'atterraggio automatico si è fermato prima del merge" };
    case "realign-duplicate-id-ambiguous":
      return { status: "in_progress", reason: "il riallineamento ha trovato un id di spec duplicato che non sa attribuire al ramo", resume: DUPLICATE_ID_INSTRUCTION };
    case "realign-migration-collision":
      return { status: "in_progress", reason: "il riallineamento ha trovato una migration del ramo con lo stesso numero di una già su main", resume: MIGRATION_COLLISION_INSTRUCTION };
    case "realign-spec-id-collision":
      return { status: "in_progress", reason: "il ramo prende un id di requisito già preso su main o in una change attiva", resume: SPEC_ID_COLLISION_INSTRUCTION };
    default:
      return { status: "review", reason: "il land non è riuscito e il codice non è su main" };
  }
}

/** Where a task's work lives, resolved from its dispatch topic → worktree → project. */
export interface TaskMergeTarget {
  /** Absolute path of the project's MAIN checkout (the merge target). */
  repoPath: string;
  /** The task's worktree branch, e.g. `topics/lyrical-cobra`. */
  branch: string;
  /** Branch to merge INTO (the integration branch). */
  defaultBranch: string;
}

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Cosa la card ha CONSEGNATO: il ramo e il commit registrati quando è entrata in
 * review (`tasks.delivery_branch` / `delivery_commit`). È l'unica descrizione di
 * ciò che il reviewer ha guardato prima di cliccare «Landa su main» — il
 * worktree vivo della card può nel frattempo puntare altrove.
 */
export interface DeliverySnapshot {
  branch: string | null;
  commit: string | null;
  /**
   * The land refuses to bring `main` into the branch: a branch that is behind
   * comes back as `skipped` / `realign-needed` and nothing is merged. Set by the
   * automatic land only. The checks measured THE COMMIT THAT WAS DELIVERED; a
   * realign would land a different one (17/09: 22 lands out of 32 did), and with
   * nobody reading the result that is how a green card puts unmeasured code on
   * main. A person pressing the button keeps the realign: they read the note.
   */
  noRealign?: boolean;
  /**
   * The automatic land's last word (`landing-last-look.ts`), asked inside this
   * repo's queue, after the fetch, a moment before the merge: given the full sha
   * about to be merged (`noRealign` only), a reason to stop or `null`.
   */
  beforeMerge?: (sha: string) => Promise<string | null>;
}

/**
 * Ciò che la CARD dichiara di aver consegnato, letto dalla card e non
 * dall'agente: il ramo (`tasks.delivery_branch`) e il checkout del suo
 * progetto. Sopravvive al rilascio dell'agente, che è il punto.
 */
export interface DeclaredDelivery {
  /** Checkout principale del progetto della card. `null` = non risolto. */
  repoPath: string | null;
  /** Il ramo registrato alla consegna. `null` = la card non ne dichiara uno. */
  branch: string | null;
  /**
   * Every branch the card itself has carried (`deliveryBranch`, `priorBranch`).
   * Their commits are the card's own: a node round starts from the branch of the
   * round before, and with that branch still here every earlier commit looked
   * foreign, so the land picked the later ones alone across the merges and
   * reported a conflict a plain merge did not have (13/11, 06bf57c1).
   */
  ownRefs?: string[];
}

/** What `declaredDeliveryFor` reads of a card. */
export interface DeclaredTask {
  projectId: string;
  deliveryBranch?: string | null;
  priorBranch?: string | null;
  /** Earlier delivery branches of the card (`past_delivery_branches`). */
  pastDeliveryBranches?: string[] | null;
}

/**
 * The `declaredDelivery` wiring of the server, as a function the tests can call.
 *
 * The branch a card declares is its delivery branch, or the one it carried to
 * another machine (`priorBranch`): a card that ran on a node or the PC comes
 * back with `deliveryBranch` null and the branch only in `priorBranch`, and
 * ignoring it made the land answer `no-branch` and close the card with its code
 * outside main (12/11, 17436204 and 403aad1f). A `null` branch means no branch
 * ever existed; the checkout is still resolved, so the land can check that a
 * recorded delivery commit is on main before it says there was nothing to land.
 */
export function declaredDeliveryFor(deps: {
  getTask: (taskId: string) => DeclaredTask | null | undefined;
  resolveRepoPath: (projectId: string) => string | null;
  log?: (msg: string, err?: unknown) => void;
}): (taskId: string) => DeclaredDelivery | null {
  return (taskId) => {
    const task = deps.getTask(taskId);
    if (!task) return null;
    const branch = carriedBranch(task);
    let repoPath: string | null = null;
    try { repoPath = deps.resolveRepoPath(task.projectId); } catch (err) { deps.log?.(`[land] checkout non risolto per ${taskId}`, err); }
    // Earlier deliveries are the card's own history too: a node that re-delivers the
    // same commits under a new branch name leaves the old one behind (20/12, 4a486099,
    // 157b364b, bc2000d5: refused as reachable from other branches).
    const ownRefs = [...new Set([task.deliveryBranch, task.priorBranch, ...(task.pastDeliveryBranches ?? [])]
      .map((b) => b?.trim() || "")
      .filter((b) => b !== "" && isPlainBranchName(b)))];
    return { repoPath, branch, ownRefs };
  };
}

/** Il ramo scelto per il land, o il perché non ce n'è uno. */
export type MergeTargetChoice =
  | { target: TaskMergeTarget; via: "worktree" | "delivery" }
  | { target: null; code: LandSkipCode; reason: string };

/**
 * Dove atterra il lavoro della card. Pura: la regola si prova senza un repo.
 *
 * Il land risolveva il ramo SOLO attraverso l'agente (card → `assigned_topic_id`
 * → topic → worktree → branch). L'agente però viene rilasciato di routine — a
 * fine turno, e ogni volta che lo si ferma a mano — e da quel momento la
 * consegna diventava non-landabile: `resolveTaskMerge` rispondeva `null`, il
 * land rispondeva `no-branch` (l'unico codice che LASCIA la card chiusa) e la
 * card restava in Done col ramo intatto lì accanto. Misurato la notte del 12/08
 * su `ee5ebbb4`: `delivery_branch = topics/transient-berry` esisteva, il suo
 * worktree esisteva, mancava solo `assigned_topic_id` — e il messaggio diceva
 * «nessun worktree/branch», che era falso.
 *
 * Quindi l'agente è UN MODO di trovare il ramo, non l'unico: se la card
 * dichiara un ramo di consegna, quello basta. E il caso che lascia la card
 * chiusa torna a essere solo quello vero — nessun worktree E nessun ramo
 * dichiarato.
 */
export function chooseMergeTarget(
  live: TaskMergeTarget | null,
  declared: DeclaredDelivery | null | undefined,
  defaultBranch: string | ((repoPath: string) => string) = "main",
): MergeTargetChoice {
  if (live) return { target: live, via: "worktree" };

  const branch = declared?.branch?.trim() || null;
  if (!branch) {
    return {
      target: null, code: "no-branch",
      reason: "la card non ha un worktree e non dichiara un ramo di consegna: non c'è niente da atterrare (girata in-place, o mai dispatchata)",
    };
  }
  const repoPath = declared?.repoPath?.trim() || null;
  if (!repoPath) {
    return {
      target: null, code: "repo-unresolved",
      reason: `la card consegna il ramo \`${branch}\` ma non si trova il checkout del suo progetto: il ramo NON è su main`,
    };
  }
  return { target: { repoPath, branch, defaultBranch: typeof defaultBranch === "function" ? defaultBranch(repoPath) : defaultBranch }, via: "delivery" };
}

/** What `realign(taskId)` answers: done (with the note for the thread when a
 *  merge happened), or why it could not, in the agent's words.
 *  `commit` is the branch's own tip right after a merge that actually moved it
 *  (undefined when nothing was behind): a checkout measuring the branch
 *  elsewhere (a node delivery's throwaway worktree) needs it to follow the
 *  realign instead of staying pinned on the commit it had before. */
export type RealignOutcome =
  | { ok: true; note: string | null; commit?: string }
  | { ok: false; reason: string; files?: string[]; /** a static gate could not measure the merge: not a conflict */ unmeasured?: true; /** the merge stayed in the live worktree, only the gate is red */ kept?: true };

export interface AutoMergeDeps {
  /**
   * Resolve a task to its merge target. `null` ⇒ nothing to merge (the task ran
   * in-place with no worktree, or its worktree isn't a `branch`-mode one).
   */
  resolveTaskMerge: (taskId: string) => TaskMergeTarget | null;
  /** The integration branch of a repo (default `main`): where a declared delivery lands. */
  defaultBranchOf?: (repoPath: string) => string;
  /**
   * Il ripiego che non passa dall'agente: ciò che la CARD dichiara di aver
   * consegnato. Consultato solo quando `resolveTaskMerge` non risolve nulla.
   */
  declaredDelivery?: (taskId: string) => DeclaredDelivery | null;
  /** The branches of this card's previous attempts: its own history, never "another session" (see own-commits.ts `ownRefs`). */
  ownBranches?: (taskId: string) => string[];
  /** Injected for tests. Default: real `git` via Bun.spawn (never throws — returns the code). */
  runGit?: (cwd: string, args: string[], opts?: GitRunEnv) => Promise<GitRunResult>;
  /**
   * Injected for tests. Default: `bun run build:client` via Bun.spawn with a
   * 5-minute kill switch (a wedged vite must never pin the approve queue).
   */
  runBuild?: (cwd: string) => Promise<GitRunResult>;
  /**
   * Injected for tests. Default: `bun run <script> --update-baseline` in `cwd`
   * for the generated baseline `file` (see `GENERATED_BASELINES`), with the same
   * kill switch as the build.
   */
  regenerateBaseline?: (cwd: string, file: string) => Promise<GitRunResult>;
  /**
   * Injected for tests. Default: `bun run scripts/gen-migrations-manifest.ts`
   * in `cwd`, the script that owns `server/db/migrations-embedded.ts`.
   */
  regenerateManifest?: (cwd: string) => Promise<GitRunResult>;
  /**
   * Injected for tests. Default: read `<repo>/public` and say what is missing
   * for it to be a servable bundle (`null` = it is one).
   */
  verifyBundle?: (publicDir: string) => string | null;
  log?: (msg: string, err?: unknown) => void;
  /** Injected for tests. Default: `landViaPullRequest`, tried before the local merge; `"no-pr"`, `"head-differs"`, `"main-ahead"` fall back to it. */
  landViaPullRequest?: typeof landViaPullRequest;
  /** Injected for tests: every call the board makes to GitHub through the port. Default: `githubPort()`. */
  githubPort?: () => GithubPort;
  /**
   * Injected for tests. Default: the newest pull request GitHub has for `branch`
   * (`githubPort().queueState`). Asked by `notOnMain` only, as its last witness.
   */
  pullRequestFor?: (cwd: string, branch: string) => Promise<Got<QueuedPullRequest | null>>;
  /**
   * Injected for tests. Default: every MERGED pull request of `branch` (`fetchMergedPullRequests`);
   * with only `pullRequestFor` injected, its single answer. The proof that the work is on main.
   */
  mergedPullRequestsFor?: (cwd: string, branch: string) => Promise<Got<QueuedPullRequest[]>>;
  /** Injected for tests. Default: `runStaticGates`. First red as text, or `null`. */
  staticGates?: (cwd: string) => Promise<StaticGateVerdict | null>;
  /** Injected for tests. Default: the branch's newest pull request on GitHub (`readCardPullRequest`). */
  cardPullRequest?: CardPullRequestReader;
  /** Injected for tests. Default: the merge group's jobs through `gh` (`merge-queue-ejection.ts`). */
  ejection?: EjectionPorts;
  /** When the card was last approved (review entry), ISO. An ejection older than it is re-armed once. */
  approvedAt?: (taskId: string) => string | null;
  /** When the card was last approved over a merge group's red. */
  forcedAt?: (taskId: string) => string | null;
}

/** What `buildClient` answers: the exit code, plus what is ON DISK afterwards. */
export interface BuildOutcome extends GitRunResult {
  /** What is missing from `public/` after the build, or `null` when it is whole. */
  artifact?: string | null;
}

export async function defaultRunGit(cwd: string, args: string[], opts?: GitRunEnv): Promise<GitRunResult> {
  // The land CREATES commits, so the signing identity matters (`git-identity.ts`).
  return runGit(cwd, args, { identity: true, timeoutMs: args[0] === "fetch" ? SPAWN_TIMEOUT.query : SPAWN_TIMEOUT.long, ...(opts?.env ? { env: opts.env } : {}), ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
}

const BUILD_TIMEOUT_MS = 5 * 60_000;

function defaultRunBuild(cwd: string): Promise<GitRunResult> {
  return runRepoScript(cwd, ["build:client"]);
}

/**
 * The generated gate baselines and the script that owns each one.
 *
 * Two branches that each recorded their own growth in the same file conflict
 * on every land, and nobody writes these files by hand: the resolution is
 * mechanical (main's ceilings first, then the branch's own sizes re-recorded
 * by the script that writes the format). On 2026-09-04 card 38d903e5 would
 * have gone back to its agent for `scripts/bloat-baseline.json` alone, a
 * whole turn under load for a file the script rewrites in seconds. Nothing
 * else is resolved this way: a conflict in code still goes back to the agent.
 */
export const GENERATED_BASELINES: Record<string, string> = {
  "scripts/bloat-baseline.json": "scripts/check-bloat.ts",
  "scripts/identifier-language-baseline.json": "scripts/check-identifier-language.ts",
  "scripts/comment-language-baseline.json": "scripts/check-comment-language.ts",
};

/**
 * `<pm> run <script> ...` in `cwd`, with the build's kill switch; never throws.
 *
 * `<pm>` is the package manager of the repo being landed, read from its
 * lockfile: an installed Topics.app must not assume `bun` is on the user's
 * PATH. When the manager is missing the answer is a failed result whose
 * stderr names the tool, on the same channel a failed build would use.
 */
export async function runRepoScript(cwd: string, args: string[]): Promise<GitRunResult> {
  const missing = missingPackageManager(cwd);
  if (missing) return { code: 1, stdout: "", stderr: missing };
  // Real deadline (`runBounded`): with a bare `proc.kill()` on the wrapper, the script's children kept the pipe and the wait never ended.
  const r = await runBounded(runScriptArgv(cwd, args), { cwd, stderr: "pipe", timeoutMs: BUILD_TIMEOUT_MS }); // runtime-dep-ok: the package manager of the USER's project, resolved from its lockfile, not a tool Topics assumes
  if (r.spawnFailed) return { code: 1, stdout: "", stderr: r.spawnError ?? "" };
  return { code: r.exitCode ?? 124, stdout: r.stdout, stderr: r.stderr };
}

async function defaultRegenerateBaseline(cwd: string, file: string): Promise<GitRunResult> {
  const script = GENERATED_BASELINES[file];
  if (!script) return { code: 1, stdout: "", stderr: `${file}: not a generated baseline` };
  return runRepoScript(cwd, [script, "--update-baseline"]);
}

/**
 * The embedded migrations manifest and the script that owns it. `.gitattributes`
 * merges it as `union`, so two cards that each add a migration merge without a
 * conflict - and without an order: the lines land as they arrive. The runtime
 * sorts (`resolveMigrations`), the gate does not forgive, and on 2026-09-04 card
 * 230bdc3f spent a turn regenerating it by hand after the realign.
 */
const MIGRATIONS_SQL_DIR = "server/db/migrations";
const MIGRATIONS_MANIFEST = "server/db/migrations-embedded.ts";
const MIGRATIONS_MANIFEST_SCRIPT = "scripts/gen-migrations-manifest.ts";

/** Where requirement specs live, relative to the repo root (see `shared/spec-duplicate-ids.ts`). */
const OPENSPEC_SPECS_DIR = "openspec/specs";

function defaultStaticGates(cwd: string): Promise<StaticGateVerdict | null> {
  return runStaticGates(cwd, runRepoScript);
}

function defaultRegenerateManifest(cwd: string): Promise<GitRunResult> {
  return runRepoScript(cwd, [MIGRATIONS_MANIFEST_SCRIPT]);
}

export function createTaskAutoMerge(deps: AutoMergeDeps) {
  const runGit = deps.runGit ?? defaultRunGit;
  const landViaPr = deps.landViaPullRequest ?? landViaPullRequest;
  const runBuild = deps.runBuild ?? defaultRunBuild;
  const regenerateBaseline = deps.regenerateBaseline ?? defaultRegenerateBaseline;
  const regenerateManifest = deps.regenerateManifest ?? defaultRegenerateManifest;
  const staticGates = deps.staticGates ?? defaultStaticGates;
  const verifyBundle = deps.verifyBundle ?? bundleBreakageReason;
  const log = deps.log ?? (() => {});
  const gh = deps.githubPort ?? githubPort;
  /** A waiting land while GitHub's merge queue holds the branch's pull request (`card-pull-request.ts`). */
  const heldByMergeQueue = async (repoPath: string, branch: string, taskId: string | null = null): Promise<AutoMergeResult | null> => {
    const tip = (await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]).catch(() => null))?.stdout.trim() || null;
    const rearm: Rearm = {
      approvedAt: taskId ? deps.approvedAt?.(taskId) ?? null : null,
      forcedAt: taskId ? deps.forcedAt?.(taskId) ?? null : null,
      enqueue: async (pr, head) => {
        const port = gh();
        if (!port.requeueState || !port.enqueuePullRequest) return { ok: false, error: "the port cannot re-enqueue" };
        const state = await port.requeueState(repoPath, (await port.repo(repoPath).then((r) => (r.ok ? r.value : ""))), pr);
        if (!state.ok) return state;
        if (state.value.headRefOid !== head) return { ok: false, error: "the head moved" };
        if (state.value.mergeable !== "MERGEABLE" || state.value.requiredRed.length) return { ok: false, error: `non unibile o controlli rossi (${state.value.mergeable})`, later: state.value.mergeable === "UNKNOWN" };
        return port.enqueuePullRequest(repoPath, state.value.id, head);
      },
    };
    const held = await mergeQueueHold(deps.cardPullRequest ?? readCardPullRequest, repoPath, branch, tip, deps.ejection, rearm);
    return held && { status: "skipped", code: held.code, reason: held.reason, ...("note" in held && held.note ? { note: held.note } : {}) };
  };

  /** `tip`, when the branch's open pull request points at exactly it and its checks concluded green. */
  const greenPullRequestHead = async (repoPath: string, branch: string, tip: string): Promise<string | null> => {
    if (!tip) return null;
    try {
      const port = gh();
      const repo = await port.repo(repoPath);
      if (!repo.ok) return null;
      const pr = await port.openPullRequest(repoPath, repo.value, branch);
      if (!pr.ok || !pr.value || pr.value.headRefOid !== tip) return null;
      const state = await port.pullRequestState(repoPath, repo.value, pr.value.number);
      return state.ok && !state.value.checksPending && state.value.checksGreen === true ? tip : null;
    } catch (err) {
      log(`[automerge] cannot read the pull request of '${branch}'`, err);
      return null;
    }
  };

  // Serialize per repo path so two approvals on the same project never run
  // overlapping git operations against the same working tree (task e33820da).
  const repoQueue = makeSerialQueue();
  function chain<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return repoQueue.enqueue(key, fn);
  }

  /**
   * `git fetch origin B:B`, then a check that nothing on origin was left behind.
   * Returns the refusal reason when origin holds PATCHES of `branch` that the
   * local one lacks (the fetch is non-forced, so a branch checked out in a
   * worktree or diverged is not moved); `null` when nothing is missing, or when
   * there is no origin or no such branch there.
   *
   * Patches, not shas: every delivery is pushed and the agents are told to
   * `git rebase main`, so a local branch rebased after its push differs from
   * origin by sha alone and must land (`resolveLanding` reports it as drift).
   * `git cherry` compares by patch-id: a `+` line is a commit of origin whose
   * change the local branch does not carry.
   */
  async function fetchBranchFromOrigin(repoPath: string, branch: string): Promise<string | null> {
    if (!isPlainBranchName(branch)) return null;
    await runGit(repoPath, ["fetch", "--no-tags", "origin", `refs/heads/${branch}:refs/heads/${branch}`]).catch(() => undefined);
    const remote = await runGit(repoPath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]).catch(() => null);
    const sha = remote && remote.code === 0 ? remote.stdout.trim().split(/\s+/)[0] ?? "" : "";
    if (!sha) return null;
    const contained = await runGit(repoPath, ["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`]);
    if (contained.code === 0) return null;
    // A refused fetch may not have brought the objects: fetch them without moving any ref.
    const known = await runGit(repoPath, ["cat-file", "-e", `${sha}^{commit}`]);
    if (known.code !== 0) await runGit(repoPath, ["fetch", "--no-tags", "origin", `refs/heads/${branch}`]).catch(() => undefined);
    const cherry = await runGit(repoPath, ["cherry", `refs/heads/${branch}`, sha]);
    const missing = cherry.code === 0 ? cherry.stdout.split("\n").filter((l) => l.startsWith("+")).length : -1;
    if (missing === 0) return null;
    const what = missing > 0 ? `${missing} commit (${sha.slice(0, 8)})` : `commit (${sha.slice(0, 8)})`;
    return `il ramo \`${branch}\` su origin ha ${what} che questo checkout non ha per patch-id (il fetch non li ha portati: ramo in uso in un worktree o divergente, oppure ribasato con un conflitto risolto, che cambia il patch-id). Se il ramo locale è quello giusto, riallinealo a origin o spingilo prima di atterrare`;
  }

  /**
   * Il ramo da pubblicare, e cosa dire se non è lo scatto della consegna.
   *
   * Il land risolve il ramo dal worktree VIVO della card (`resolveTaskMerge`),
   * ma una card che è stata ri-dispatchata più volte ha avuto PIÙ worktree e più
   * rami: il binding vivo non è per forza quello che il reviewer ha approvato.
   * Misurato l'11/08 sulla card `e54a9be6`: consegnata su `topics/cheery-shepherd`
   * (dove l'umano aveva anche aggiunto il commit che rimetteva `lint` a 0), il
   * land ha mergiato `topics/gilded-galleon` — un altro ramo della STESSA card,
   * con una copia più vecchia dello stesso lavoro — e poi l'ha potato. Su main è
   * atterrata la copia vecchia, `lint` è tornato rosso, e il thread non ha detto
   * niente perché per il land era un merge riuscito come tutti gli altri.
   *
   * Quindi: si pubblica il ramo CONSEGNATO quando esiste, e ogni scostamento
   * dallo scatto della consegna (ramo diverso, commit aggiunti dopo, commit di
   * consegna riscritto da un rebase) diventa una riga nel thread.
   */
  async function resolveLanding(
    repoPath: string,
    liveBranch: string,
    delivery: DeliverySnapshot | undefined,
  ): Promise<{ branch: string; drift: string | null }> {
    const notes: string[] = [];
    let branch = liveBranch;

    const delBranch = delivery?.branch?.trim() || null;
    if (delBranch && delBranch !== liveBranch) {
      const exists = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${delBranch}^{commit}`]);
      if (exists.code === 0 && exists.stdout.trim() !== "") {
        branch = delBranch;
        notes.push(
          `pubblico il ramo CONSEGNATO \`${delBranch}\`, non \`${liveBranch}\` a cui punta il worktree vivo della card: ` +
          `la card ha avuto più rami e quello approvato è il primo`,
        );
      } else {
        notes.push(
          `il ramo consegnato \`${delBranch}\` non esiste più (potato o rinominato): pubblico \`${liveBranch}\`, ` +
          `il ramo del worktree vivo. Se la consegna aveva commit solo lì, NON sono su main`,
        );
      }
    }

    const delCommit = delivery?.commit?.trim() || null;
    if (delCommit) {
      const reachable = await runGit(repoPath, ["merge-base", "--is-ancestor", delCommit, branch]);
      if (reachable.code === 0) {
        // Main's own commits entered by the realigns are not "added after the delivery" (false alarm, card a9093b8e): not counted. `--no-merges` drops the realign merges themselves.
        const range = `${delCommit}..${branch}`;
        let after = await runGit(repoPath, ["rev-list", "--count", "--no-merges", range, "^origin/main"]);
        if (after.code !== 0) after = await runGit(repoPath, ["rev-list", "--count", "--no-merges", range]);
        const n = Number(after.stdout.trim());
        if (after.code === 0 && Number.isFinite(n) && n > 0) {
          notes.push(
            addedAfterDeliveryNote(n),
          );
        }
      } else {
        notes.push(
          deliveryNotOnBranchNote(),
        );
      }
    }

    return { branch, drift: notes.length > 0 ? notes.join("; ") : null };
  }

  /**
   * The realign of a card's branch on `defaultBranch`, on its own. Used by the
   * land (before merging) and by the pre-review checks (before measuring): the
   * gate must see the tree that will land, or a baseline main has already
   * moved shows up as an "inherited" red on the card. `target.branch` is read
   * at call time: the land may still swap the branch it publishes after
   * building this.
   */
  function realignmentFor(
    target: { repoPath: string; defaultBranch: string; readonly branch: string },
    onRealigned: (note: string, commit: string | null) => void,
    gates?: (cwd: string) => Promise<StaticGateVerdict | null>,
    // Pre-review only: a red gate leaves the merge in the agent's LIVE worktree,
    // so the agent fixes the merged tree in the same turn instead of redoing the
    // merge (often against a stale local main on a node) and bouncing again.
    keepMergeOnRed = false,
    queueHold: () => Promise<AutoMergeResult | null> = () => heldByMergeQueue(target.repoPath, target.branch),
  ) {
    const { repoPath, defaultBranch } = target;
    async function branchWorktree(): Promise<string | null> {
      const r = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
      if (r.code !== 0) return null;
      let path: string | null = null;
      for (const raw of r.stdout.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("worktree ")) path = line.slice("worktree ".length).trim() || null;
        // A registration whose tree is gone (a discard killed between its
        // rename and its prune, `worktree-discard.ts`) is no live checkout:
        // the realign makes its own, and its `prune` drops this one.
        else if (line === `branch refs/heads/${target.branch}`) return path && existsSync(path) ? path : null;
      }
      return null;
    }

    /**
     * Riporta `main` DENTRO il ramo, quando il ramo è indietro.
     *
     * Il perché: con N agenti in parallelo main avanza mentre la card aspetta la
     * review, e un ramo che invecchia comincia a non essere più valutabile —
     * misurato la notte del 12/08 su `ddf66270`, dove il rimedio (un merge
     * pulito, zero conflitti) l'ha dovuto fare un umano a mano nel checkout
     * perché dalla card non c'era nessun modo di dirlo. Nessuno dovrebbe fare a
     * mano una fusione che non ha conflitti.
     *
     * Le stesse cautele del land, dall'altro verso:
     *   • si fonde solo su un albero PULITO (i rifiuti degli agenti non contano,
     *     `worktreeRealDirt` li conosce): mai inglobare la WIP di qualcuno;
     *   • su conflitto `merge --abort` e si NOMINANO i file, così l'agente sa
     *     dove guardare invece di sentirsi dire «conflitto»;
     *   • niente push, niente rebase: la storia del ramo non si riscrive sotto
     *     chi la sta guardando, ci si aggiunge un merge.
     */
    /**
     * Inside a conflicted merge of `defaultBranch` into the target.branch: take main's
     * copy of each generated baseline, let its script re-record the tree it
     * now sits in, stage, and complete the merge. `false` = something did not
     * go (a temp worktree without `node_modules`, a script that fails, a path
     * still unmerged): the caller aborts the merge, and the tree is as it was.
     */
    /**
     * After a realign merge that touched the migrations on either side, the
     * script rewrites the manifest and the merge commit takes it: our own
     * commit, seconds old, never published. A fast-forward has no second
     * parent and nothing to reorder; a script that fails is logged, and the
     * gate says the rest.
     */
    async function refreshMigrationsManifest(cwd: string): Promise<void> {
      const touched = await runGit(cwd, ["diff", "--name-only", "HEAD^1", "HEAD^2", "--", MIGRATIONS_SQL_DIR, MIGRATIONS_MANIFEST]);
      if (touched.code !== 0 || touched.stdout.trim() === "") return;
      const gen = await regenerateManifest(cwd);
      if (gen.code !== 0) {
        log(`[automerge] manifest delle migration non rigenerato in ${cwd}: ${(gen.stderr || gen.stdout).trim().slice(-300)}`);
        return;
      }
      const changed = await runGit(cwd, ["status", "--porcelain", "--", MIGRATIONS_MANIFEST]);
      if (changed.code !== 0 || changed.stdout.trim() === "") return;
      await runGit(cwd, ["add", "--", MIGRATIONS_MANIFEST]);
      await runGit(cwd, ["commit", "--amend", "--no-edit"]);
    }

    async function settleGeneratedBaselines(cwd: string, files: string[]): Promise<boolean> {
      for (const file of files) {
        const take = await runGit(cwd, ["checkout", defaultBranch, "--", file]);
        if (take.code !== 0) return false;
        const rewrite = await regenerateBaseline(cwd, file);
        if (rewrite.code !== 0) {
          log(`[automerge] ${file}: rigenerazione fallita nel worktree ${cwd}: ${(rewrite.stderr || rewrite.stdout).trim().slice(-300)}`);
          return false;
        }
      }
      const add = await runGit(cwd, ["add", "--", ...files]);
      if (add.code !== 0) return false;
      const left = await runGit(cwd, ["diff", "--diff-filter=U", "--name-only"]);
      if (left.code !== 0 || left.stdout.trim() !== "") return false;
      // `--no-edit`: the message the merge was started with (MERGE_MSG) stays.
      const commit = await runGit(cwd, ["commit", "--no-edit"]);
      return commit.code === 0;
    }

    /**
     * Two card branches picking the same "next free id" for a new requirement:
     * the merge is clean on text (the two blocks never touch each other), but
     * the spec now defines that id TWICE, and R6 of `check-spec-coverage.ts`
     * only sees it in CI, 15-20 minutes later. Settled right here, the moment
     * it can still be told apart: the occurrence whose heading line is not on
     * `defaultBranch` is the branch's new one, renumbered to the next free id
     * of the same prefix, with its `@covers` and comment references rewritten
     * in every file the branch itself touched. `ambiguous` = cannot tell which
     * occurrence is whose: never guess, hand it back with the id and the free
     * number instead of maybe renumbering main's own requirement.
     */
    /**
     * 1-indexed line numbers of `file` as it reads at `ref` (the merge commit)
     * that the BRANCH itself wrote: `git blame` credits each line to the
     * commit that introduced it, and a line whose commit is not an ancestor of
     * `defaultBranch` can only have come from the branch side of the merge.
     * Unlike matching added lines by TEXT, this still tells the two sides
     * apart when main and the branch add the exact same line independently (a
     * real merge keeps both as separate lines, it never deduplicates them).
     */
    async function branchOwnedLines(cwd: string, ref: string, file: string, onDefaultBranch: Map<string, boolean>): Promise<Set<number>> {
      const blame = await runGit(cwd, ["blame", "--porcelain", ref, "--", file]);
      if (blame.code !== 0) return new Set();
      const shaAtLine = new Map<number, string>();
      for (const line of blame.stdout.split("\n")) {
        const m = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(line);
        if (m) shaAtLine.set(Number.parseInt(m[2]!, 10), m[1]!);
      }
      const owned = new Set<number>();
      for (const [lineNo, sha] of shaAtLine) {
        let known = onDefaultBranch.get(sha);
        if (known === undefined) {
          known = (await runGit(cwd, ["merge-base", "--is-ancestor", sha, defaultBranch])).code === 0;
          onDefaultBranch.set(sha, known);
        }
        if (!known) owned.add(lineNo);
      }
      return owned;
    }

    /**
     * Whether `lineText` in the merged `file` stands for an insertion git
     * collapsed: both the branch and `defaultBranch` added that exact line
     * text independently (at the same spot, which is why git kept only one
     * copy instead of two). Counting occurrences across the three trees tells
     * a real collapse apart from two DISTINCT lines that merely share text
     * (which the merge keeps as two lines, at two different positions): if
     * branch and main between them added `lineText` N times more than base
     * had it, but the merged file has fewer than that many more, some of
     * those additions must have landed on top of each other.
     */
    async function lineCollapsedByMerge(cwd: string, mergeBase: string, headBefore: string, file: string, lineText: string): Promise<boolean> {
      const countAt = async (ref: string): Promise<number> => {
        const show = await runGit(cwd, ["show", `${ref}:${file}`]);
        if (show.code !== 0) return 0;
        return show.stdout.split("\n").filter((l) => l === lineText).length;
      };
      const [baseCount, branchCount, mainCount] = await Promise.all([countAt(mergeBase), countAt(headBefore), countAt(defaultBranch)]);
      const expected = branchCount + mainCount - baseCount;
      const abs = join(cwd, file);
      const mergedCount = existsSync(abs) ? readFileSync(abs, "utf8").split("\n").filter((l) => l === lineText).length : 0;
      return mergedCount < expected;
    }

    async function renumberDuplicateSpecIds(
      cwd: string, headBefore: string,
    ): Promise<{ note: string | null; ambiguous?: { id: string; freeId: string; file: string } }> {
      // Grabbed before any of this function's own writes: the merge commit
      // `cwd` sits on right now, for `branchOwnedLines` to blame below.
      const mergedHead = (await runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      const mergeBase = (await runGit(cwd, ["merge-base", headBefore, defaultBranch])).stdout.trim();
      if (!mergeBase) return { note: null };
      const specDiff = await runGit(cwd, ["diff", "--name-only", mergeBase, headBefore, "--", OPENSPEC_SPECS_DIR]);
      const specFiles = specDiff.code === 0 ? specDiff.stdout.split("\n").map((f) => f.trim()).filter((f) => f.endsWith(".md")) : [];
      if (!specFiles.length) return { note: null };

      const renamed: { file: string; oldId: string; newId: string }[] = [];
      for (const file of specFiles) {
        const abs = join(cwd, file);
        if (!existsSync(abs)) continue; // the merge may have deleted it on one side
        const mergedText = readFileSync(abs, "utf8");
        const mainShow = await runGit(cwd, ["show", `${defaultBranch}:${file}`]);
        const mainText = mainShow.code === 0 ? mainShow.stdout : null;
        const plans = planDuplicateIds(mergedText, mainText);
        const ambiguous = plans.find(isAmbiguousPlan);
        if (ambiguous) return { note: null, ambiguous: { id: ambiguous.id, freeId: ambiguous.freeId, file } };
        const toRenumber = plans.filter(isRenumberPlan).sort((a, b) => b.branchOccurrence.idStart - a.branchOccurrence.idStart);
        let newText = mergedText;
        for (const plan of toRenumber) {
          newText = applyRenumber(newText, plan.branchOccurrence, plan.newId);
          renamed.push({ file, oldId: plan.id, newId: plan.newId });
        }
        if (newText !== mergedText) writeFileSync(abs, newText);
      }
      if (!renamed.length) return { note: null };

      // `@covers`, Playwright annotations and comments: rewritten only on the
      // LINES the branch itself owns in files it touched, never on a line main
      // wrote (its own occurrence of the id means something else there, and a
      // whole-file replace would corrupt it even when the file is shared, or
      // when main added the exact same line — see `rewriteIdReferences`).
      const allDiff = await runGit(cwd, ["diff", "--name-only", mergeBase, headBefore]);
      const touched = allDiff.code === 0 ? allDiff.stdout.split("\n").map((f) => f.trim()).filter(Boolean) : [];
      const specFileSet = new Set(specFiles);
      const onDefaultBranch = new Map<string, boolean>(); // shared across every file: a blamed commit answers the same "is it on main" question everywhere
      for (const f of touched) {
        if (specFileSet.has(f)) continue; // already rewritten above, by offset
        const abs = join(cwd, f);
        if (!existsSync(abs)) continue;
        let text = readFileSync(abs, "utf8");
        if (!renamed.some(({ oldId }) => text.includes(oldId))) continue; // no old id left in this file: skip the blame entirely
        const ownedLines = mergedHead ? await branchOwnedLines(cwd, mergedHead, f, onDefaultBranch) : new Set<number>();
        if (ownedLines.size === 0) continue;
        let changed = false;
        for (const { oldId, newId } of renamed) {
          const lines = text.split("\n");
          const collapsedLines = new Set<number>();
          for (const lineNo of ownedLines) {
            const lineText = lines[lineNo - 1];
            if (lineText === undefined || !lineText.includes(oldId)) continue;
            if (await lineCollapsedByMerge(cwd, mergeBase, headBefore, f, lineText)) collapsedLines.add(lineNo);
          }
          const { text: after, ambiguous } = rewriteIdReferences(text, oldId, newId, ownedLines, collapsedLines);
          if (ambiguous) return { note: null, ambiguous: { id: oldId, freeId: newId, file: f } };
          if (after !== text) { text = after; changed = true; }
        }
        if (changed) writeFileSync(abs, text);
      }

      if (!(await amendWithStagedRewrite(cwd, runGit))) return { note: null };
      const note = renamed.length === 1
        ? `l'id \`${renamed[0]!.oldId}\` era definito due volte nella spec fusa: quello del ramo l'ho rinumerato in \`${renamed[0]!.newId}\` (e i suoi @covers/riferimenti nei file che il ramo ha toccato)`
        : `${renamed.length} id erano definiti due volte nella spec fusa: quelli del ramo li ho rinumerati (${renamed.map((r) => `${r.oldId} -> ${r.newId}`).join(", ")}) insieme ai loro @covers/riferimenti`;
      return { note };
    }

    /** Takes the realign merge back; a non-null answer says why it stayed (see `undoLandMerge`). */
    const undoMerge = (cwd: string, before: string, live: boolean) =>
      undoLandMerge(runGit, { cwd, before, live, branch: target.branch, defaultBranch });
    const leftNote = (why: string | null) => (why ? `. La fusione è rimasta nel worktree: ${why}` : "");

    /** Fast static gates on the merged tree; red = branch reset, so the next land measures again. */
    async function redGates(wtPath: string, before: string | null, behind: number, live: boolean): Promise<AutoMergeResult | null> {
      const verdict = gates ? await gates(wtPath) : null; if (!verdict) return null;
      const unmeasured = verdict.kind === "unmeasured";
      const kept = !unmeasured && live && keepMergeOnRed;
      const left = before && !kept ? await undoMerge(wtPath, before, live) : null;
      return { status: "skipped", code: unmeasured ? "realign-gates-unmeasured" : kept ? "realign-gates-red-kept" : "realign-gates-red",
        reason: `il ramo '${target.branch}' era indietro di ${behind} commit su '${defaultBranch}' e ${unmeasured ? "i cancelli statici non hanno potuto misurare la fusione" : "la fusione fa uscire rosso un cancello statico"}: ${verdict.detail}. ${kept ? "La fusione è rimasta nel tuo worktree" : left ? `Non ho spinto niente${leftNote(left)}` : "Non ho spinto niente, il ramo è com'era"}` };
    }

    const repairOrder = () => repairManifestOrder({
      show: () => runGit(repoPath, ["show", `${target.branch}:${MIGRATIONS_MANIFEST}`]), regenerate: regenerateManifest, log, restore: (cwd) => runGit(cwd, ["checkout", "--", MIGRATIONS_MANIFEST]),
      commit: (cwd) => runGit(cwd, ["commit", "-m", "Reorder the migrations manifest after the merge", "--", MIGRATIONS_MANIFEST]),
      withWorktree: async (run) => {
        const live = await branchWorktree(), wtPath = live ?? join(scratchDir("realign"), scratchId(repoPath, target.branch));
        if (live) { if ((await worktreeRealDirt(live, runGit)).length === 0) await run(live); return; }
        await discardWorktree(runGit, repoPath, wtPath); if ((await runGit(repoPath, ["worktree", "add", wtPath, target.branch])).code !== 0) return;
        try { await run(wtPath); } finally { await discardWorktree(runGit, repoPath, wtPath); }
      },
    });

    async function realignOnMain(): Promise<AutoMergeResult | null> {
      // `merge-base --is-ancestor` invece di contare: una domanda sola, e la
      // risposta «main è già dentro» è quella del caso normale.
      const ancestor = await runGit(repoPath, ["merge-base", "--is-ancestor", defaultBranch, target.branch]);
      if (ancestor.code === 0) {
        const repaired = await repairOrder();
        // The reorder commit is new on `target.branch`: the caller must count
        // the branch's commits again, same as after a clean realign merge, or
        // the foreign-commits gate compares a stale total against a fresh
        // count and mistakes a mixed branch for an all-own one (or the other
        // way round when no other local branch exists).
        if (repaired.committed) {
          // The reorder commit is the new head: the caller pins the delivery on it.
          const head = await runGit(repoPath, ["rev-parse", target.branch]);
          const sha = head.code === 0 ? head.stdout.trim() || null : null;
          onRealigned(`il manifest delle migration era fuori ordine dopo una fusione a mano di '${defaultBranch}' nel ramo: l'ho riordinato con un commit`, sha);
        }
        const clash = await specIdCollision(runGit, repoPath, target.branch, defaultBranch);
        if (clash) return { status: "skipped", code: "realign-spec-id-collision", reason: clash };
        return null;
      }
      const cnt = await runGit(repoPath, ["rev-list", "--count", `${target.branch}..${defaultBranch}`]);
      const behind = Number.parseInt(cnt.stdout.trim(), 10);
      // Non un numero = git non ha risposto (e non che il ramo sia a posto): si
      // lascia fare al land di prima, che ha già i suoi cancelli per dirlo.
      if (!Number.isFinite(behind) || behind <= 0) return null;
      const held = await queueHold(); // queued: a new head would take the PR out of the queue
      if (held) return held;

      const live = await branchWorktree();
      const wtPath = live ?? join(scratchDir("realign"), scratchId(repoPath, target.branch));
      if (live) {
        const dirt = await worktreeRealDirt(live, runGit);
        if (dirt.length > 0) {
          return {
            status: "skipped", code: "realign-blocked",
            reason:
              `il ramo '${target.branch}' è indietro di ${behind} commit su '${defaultBranch}' e va riallineato, ma il suo ` +
              `worktree (${live}) ha ${dirt.length} file non committati (${dirt.slice(0, 3).join(", ")}): ` +
              "riportare main dentro il ramo li ingloberebbe nella fusione. Committa o scarta quel lavoro, poi rilancia il land",
          };
        }
      } else {
        await discardWorktree(runGit, repoPath, wtPath);
        const add = await runGit(repoPath, ["worktree", "add", wtPath, target.branch]);
        if (add.code !== 0) {
          return {
            status: "skipped", code: "realign-blocked",
            reason:
              `il ramo '${target.branch}' è indietro di ${behind} commit su '${defaultBranch}' e va riallineato, ma non si è ` +
              `potuto creare un worktree su cui fonderlo: ${(add.stderr || add.stdout).trim().slice(-200) || "git worktree add fallito"}`,
          };
        }
      }

      const headBefore = (await runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim() || null;
      try {
        const msg = `Riporta ${defaultBranch} nel ramo prima del land`;
        const merge = await runGit(wtPath, ["merge", "--no-edit", "-m", msg, defaultBranch]);
        if (merge.code !== 0) {
          const unmerged = await runGit(wtPath, ["diff", "--diff-filter=U", "--name-only"]);
          const files = unmerged.code === 0 ? unmerged.stdout.split("\n").map((f) => f.trim()).filter(Boolean) : [];
          // GENERATED BASELINES SETTLE THEMSELVES (see `GENERATED_BASELINES`).
          // Only when EVERY conflicting path is one of them: a code conflict
          // next to a baseline still goes back to the agent, whole.
          if (files.length > 0 && files.every((f) => Object.hasOwn(GENERATED_BASELINES, f))
            && await settleGeneratedBaselines(wtPath, files)) {
            await refreshMigrationsManifest(wtPath);
            const which = files.length === 1 ? "una baseline generata" : `${files.length} baseline generate`;
            const afterSettle = (await runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim() || null;
            onRealigned(
              `il ramo era indietro di ${behind} commit su '${defaultBranch}': ci ho riportato main dentro; ` +
              `l'unico conflitto era su ${which} (${files.join(", ")}), che ho rigenerato dallo script che la scrive ` +
              "prima di valutare i cancelli", afterSettle);
            return await redGates(wtPath, headBefore, behind, live !== null);
          }
          await runGit(wtPath, ["merge", "--abort"]).catch(() => undefined);
          // Un merge può fallire SENZA conflitti: git si rifiuta di partire
          // perché sovrascriverebbe un file non tracciato, o l'albero non è
          // pronto. Non c'è niente da riconciliare e mandarlo all'agente come
          // «conflitto» gli farebbe cercare marcatori che non esistono: si dice
          // quello che git ha detto, e la card torna all'umano.
          if (files.length === 0) {
            return {
              status: "skipped", code: "realign-blocked",
              reason:
                `il ramo '${target.branch}' è indietro di ${behind} commit su '${defaultBranch}' e riportare main dentro il ramo ` +
                `non è nemmeno partito (nessun file in conflitto): ${(merge.stderr || merge.stdout).trim().slice(-300) || "git merge fallito"}`,
            };
          }
          return { status: "conflict", branch: target.branch, realignConflict: { behind, files } };
        }
        await refreshMigrationsManifest(wtPath);
        if (headBefore) {
          // Two layers of the same problem (two card branches claiming the same
          // "next free number"), both settled BEFORE the gates run rather than 15-20
          // minutes later in CI: a migration number is a hard stop (the runner would
          // apply both files silently, in file-name order, never what either card
          // meant); a duplicate spec id is renumbered on the branch's own copy.
          const migClash = await migrationNumberCollision(runGit, repoPath, target.branch, defaultBranch);
          if (migClash) {
            const left = await undoMerge(wtPath, headBefore, live !== null);
            return { status: "skipped", code: "realign-migration-collision", reason: migClash + leftNote(left) };
          }
          const dup = await renumberDuplicateSpecIds(wtPath, headBefore);
          if (dup.ambiguous) {
            const left = await undoMerge(wtPath, headBefore, live !== null);
            return {
              status: "skipped", code: "realign-duplicate-id-ambiguous",
              reason:
                `la fusione di '${defaultBranch}' nel ramo porta due definizioni di \`${dup.ambiguous.id}\` in ` +
                `${dup.ambiguous.file} e non riesco a dire con certezza quale sia quella del ramo. Rinumerala tu nel ` +
                `primo id libero (\`${dup.ambiguous.freeId}\`), aggiorna i suoi @covers/riferimenti, poi rimetti in review` + leftNote(left),
            };
          }
          // After the renumbering: a duplicate inside `openspec/specs` is settled above, what is left
          // (typically an id already in an active change) is not the branch's to keep.
          const specClash = await specIdCollision(runGit, wtPath, "HEAD", defaultBranch);
          if (specClash) {
            const left = await undoMerge(wtPath, headBefore, live !== null);
            return { status: "skipped", code: "realign-spec-id-collision", reason: specClash + leftNote(left) };
          }
          const afterMerge = (await runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim() || null;
          onRealigned(
            `il ramo era indietro di ${behind} commit su '${defaultBranch}': ci ho riportato main dentro (fusione pulita, ` +
            `nessun conflitto) prima di valutare i cancelli` + (dup.note ? `; ${dup.note}` : ""),
            afterMerge);
        } else {
          const afterMerge = (await runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim() || null;
          onRealigned(`il ramo era indietro di ${behind} commit su '${defaultBranch}': ci ho riportato main dentro (fusione pulita, nessun conflitto) prima di valutare i cancelli`, afterMerge);
        }
        return await redGates(wtPath, headBefore, behind, live !== null);
      } finally {
        if (!live) {
          await discardWorktree(runGit, repoPath, wtPath);
        }
      }
    }

    return { realignOnMain };
  }

  /**
   * What the pre-review checks ask before running: bring main into the card's
   * branch. `ok:false` is a verdict, not a hiccup: the merge conflicted or the
   * tree was dirty, and the checks must not measure a stale base.
   */
  async function realign(taskId: string): Promise<RealignOutcome> {
    // The agent's worktree when there is one, else the branch the card declares:
    // a delivery planted from another machine has a branch and no worktree, and
    // the checks must measure the tree that will land all the same.
    const target = chooseMergeTarget(deps.resolveTaskMerge(taskId), deps.declaredDelivery?.(taskId) ?? null, deps.defaultBranchOf).target;
    if (!target) return { ok: true, note: null };
    return chain(target.repoPath, async () => {
      let note: string | null = null;
      let commit: string | undefined;
      const fresh = await resolveLandingBaseFresh(runGit, target.repoPath, target.defaultBranch);
      const base = fresh.ref;
      // Same rule as the land: a merge of a stale trunk is not the tree that will
      // land, and its gates would blame the agent for main's unseen commits.
      // Not the agent's fault: the checks run on the branch as it is.
      if (fresh.stale) {
        return {
          ok: false, unmeasured: true,
          reason: `base non aggiornata: il fetch di '${base}' non è riuscito (${fresh.fetchError}), non riallineo il ramo su una copia vecchia di '${target.defaultBranch}'`,
        };
      }
      const blocked = await realignmentFor({ ...target, defaultBranch: base }, (n, c) => { note = n; commit = c ?? undefined; }, staticGates, true).realignOnMain();
      if (!blocked) return { ok: true, note, commit };
      // Queued on GitHub: nothing merged, nothing to push; the checks measure the branch as it is.
      if (blocked.status === "skipped" && blocked.code === "pull-request-waiting-ci") return { ok: true, note: null };
      if (blocked.status === "skipped" && blocked.code === "realign-gates-red-kept") return { ok: false, reason: blocked.reason, kept: true };
      if (blocked.status === "conflict") {
        const files = blocked.realignConflict?.files ?? [];
        return {
          ok: false, files,
          reason: `riportare main nel ramo ha fatto conflitto su ${files.length} file: ${files.slice(0, 20).join(", ") || "nessun file elencabile"}`,
        };
      }
      if (blocked.status === "skipped") return { ok: false, reason: blocked.reason, ...(blocked.code === "realign-gates-unmeasured" && { unmeasured: true as const }) };
      return { ok: true, note, commit };
    });
  }

  /**
   * Why the delivered commit is NOT on `mainRef`, or `null` when it is: by
   * descent, as the land's own copy, or by content (`commitStatusFromRepo`).
   *
   * "Nothing to land" and "no branch" leave a card accepted, and on 13/11 (card
   * 06bf57c1) one of them was said about a commit main did not have. Every such
   * answer now passes here first.
   */
  async function mergedPullRequestCarriesOn(repo: string, branch: string, sha: string): Promise<boolean> {
    const ask = deps.mergedPullRequestsFor
      ?? (deps.pullRequestFor
        ? async (cwd: string, b: string): Promise<Got<QueuedPullRequest[]>> => {
          const one = await deps.pullRequestFor!(cwd, b);
          return one.ok ? { ok: true, value: one.value ? [one.value] : [] } : one;
        }
        : async (cwd: string, b: string): Promise<Got<QueuedPullRequest[]>> => {
          const slug = await gh().repo(cwd);
          return slug.ok ? fetchMergedPullRequests(cwd, slug.value, b) : slug;
        });
    const got = await ask(repo, branch.replace(/^origin\//, "")).catch((e: unknown): Got<QueuedPullRequest[]> => ({ ok: false, error: String(e) }));
    return mergedPullRequestCarries(got, sha, async (d, head) => (await runGit(repo, ["merge-base", "--is-ancestor", d, head])).code === 0);
  }

  async function notOnMain(repo: string, sha: string, mainRef: string, branch?: string): Promise<string | null> {
    if ((await commitIsIn(repo, sha, mainRef, { runGit })) === true) return null;
    if ((await commitStatusFromRepo(repo, sha, mainRef, runGit)) === "merged") return null;
    // The delivered commit can predate the realign merge that was squashed: the
    // branch head is what actually landed, so it counts as evidence too.
    if (branch) {
      let headSha = "";
      for (const ref of [branch, `origin/${branch}`]) {
        const head = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        if (head.code === 0) { headSha = head.stdout.trim(); break; }
      }
      // Only a head that descends from the delivery counts: a branch that never
      // carried it (rebuilt, or level with main) proves nothing about it.
      const descends = headSha && headSha !== sha && (await runGit(repo, ["merge-base", "--is-ancestor", sha, headSha])).code === 0;
      if (descends) {
        // A merge-commit head cannot speak through `commitStatusFromRepo`: ask by content.
        if ((await commitIsIn(repo, headSha, mainRef, { runGit })) === true) return null;
        if (await branchContentIsOnMain(repo, headSha, mainRef, runGit)) return null;
        if (await branchContentWasOnMain(repo, headSha, mainRef, runGit)) return null;
      }
    }
    // Last witness: GitHub. The local main can lag the squash by minutes (cards
    // f7778c9f and bff04b52, 13/12), and main may since have rewritten the same
    // lines. A MERGED pull request of THIS branch whose head is, or descends from,
    // the delivery proves it landed. No answer, or any doubt, keeps the refusal.
    if (branch && (await mergedPullRequestCarriesOn(repo, branch, sha))) return null;
    return `il land non ha trovato niente da portare, ma il commit consegnato \`${sha.slice(0, 8)}\` non è su ${mainRef}: niente è atterrato, e la card non si accetta così`;
  }

  /**
   * The ref "is it on main?" is asked of: the local integration branch, or
   * `origin/<branch>` in a checkout that has no local one (a repo that only
   * merges through pull requests). Only a definite "no such ref" switches.
   */
  async function comparableMain(repo: string, branch: string): Promise<string> {
    const local = await runGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return local.code === 1 ? `origin/${branch}` : branch;
  }

  async function tryMerge(taskId: string, title: string, delivery?: DeliverySnapshot): Promise<AutoMergeResult> {
    // A node round that came back with nothing planted and no commit: whatever
    // branch this checkout holds is an earlier round, or none exists at all.
    if (delivery?.commit?.trim() === UNPLANTED_DELIVERY_COMMIT) {
      return {
        status: "skipped", code: "delivery-absent",
        reason: "la consegna del nodo non è arrivata in questo checkout: il giro è da rifare, il ramo che c'è qui non è il suo lavoro",
      };
    }
    const declared = deps.declaredDelivery?.(taskId) ?? null;
    const choice = chooseMergeTarget(deps.resolveTaskMerge(taskId), declared, deps.defaultBranchOf);
    if (!choice.target) {
      // No branch, yet a delivery commit recorded: "nothing to land" closes the
      // card, so it holds only when that commit is on main.
      const sha = delivery?.commit?.trim();
      const repo = declared?.repoPath?.trim();
      if (choice.code === "no-branch" && sha) {
        const missing = repo ? await notOnMain(repo, sha, await comparableMain(repo, deps.defaultBranchOf?.(repo) ?? "main"), declared?.branch?.trim() || delivery?.branch?.trim() || undefined) : `il checkout del progetto non si trova, quindi non so se il commit \`${sha.slice(0, 8)}\` sia su main`;
        if (missing) return { status: "skipped", code: "not-on-main", reason: missing };
        // A reverted commit is still an ancestor of main: "no branch" would close the card without its code.
        const taken = repo ? await takenBackOnMain(runGit, repo, sha, await comparableMain(repo, deps.defaultBranchOf?.(repo) ?? "main")) : null;
        if (taken === "unclear") return { status: "skipped", code: "work-unclear", reason: WORK_UNCLEAR };
        if (taken) {
          return { status: "nothing", branch: declared?.branch?.trim() || delivery?.branch?.trim() || "", undoneOnMain: true };
        }
      }
      return { status: "skipped", code: choice.code, reason: choice.reason };
    }
    const target = choice.target;
    const { repoPath, defaultBranch } = target;
    /** What the branch is compared with: `origin/main` (`resolveLandingBaseFresh`, refused when stale). `defaultBranch` is where the result lands. */
    let base = defaultBranch;
    /** What "already on main" is asked of: `defaultBranch`, or `base` when this checkout has no local one. */
    let mainRef = defaultBranch;
    let hasLocalMain = true;

    // Riempiti da `resolveLanding` prima di qualunque merge: `branch` è il ramo
    // che si pubblica davvero, `drift` la frase da mettere nel thread.
    let branch = target.branch;
    let drift: string | null = null;
    /** Riempita dal riallineamento, se c'è stato: la frase per il thread. */
    let realigned: string | null = null;

    const mergeMsg = `merge task ${taskId}: ${title}`.replace(/\s+/g, " ").slice(0, 200);
    /** Every "nothing to land" answer, which accepts the card: refused while the delivered commit is not on main. */
    async function nothingToLand(): Promise<AutoMergeResult> {
      const sha = delivery?.commit?.trim() ?? "";
      const missing = sha ? await notOnMain(repoPath, sha, mainRef, branch) : null;
      const onMain = missing ? await contentProof(runGit, repoPath, sha, mainRef, taskId) : null;
      if (missing && !onMain) return { status: "skipped", code: "not-on-main", reason: missing };
      // Ancestry outlives a revert (`change-undone.ts`): such a commit is neither empty nor landed.
      const taken = sha && !onMain ? await takenBackOnMain(runGit, repoPath, sha, mainRef) : null;
      if (taken === "unclear") return { status: "skipped", code: "work-unclear", reason: WORK_UNCLEAR };
      if (taken) return { status: "nothing", branch, deliveryDrift: drift, undoneOnMain: true };
      // Verified against main itself, never deduced from the empty merge: a delivery with no commit proves nothing.
      const empty = !!sha && ((await commitIsIn(repoPath, sha, mainRef, { runGit })) === true || await branchContentIsOnMain(repoPath, sha, mainRef, runGit));
      return { status: "nothing", branch, deliveryDrift: drift, ...(onMain && { onMain }), ...(empty && { emptyAgainstMain: true }) };
    }

    /** The full sha the bar measured (`noRealign` only), set by the pin check below. The merge takes THIS, never the branch name: a name is read again at the merge. */
    let pinnedSha: string | null = null;

    // First-parent diff = exactly what this landing introduced on main. `cwd` is
    // wherever the merge happened (the shared checkout, or the throwaway main
    // worktree). The caller reacts per area: client/ → rebuild the served bundle,
    // server → restart, desktop-tauri → native rebuild.
    async function finishMerged(cwd: string, live: boolean, checkoutBranch: string, viaPr = false): Promise<AutoMergeResult> {
      // The title may carry text the repo's pre-push refuses: keep only the id prefix then.
      // Not after a land through the pull request: that commit is already on origin, and
      // its message was checked before GitHub wrote it (`mergeBranchHere`).
      if (!viaPr) await neutralizeRefusedMergeMessage(cwd, `merge task ${taskId}`).catch(() => false);
      const rev = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
      const diff = await runGit(cwd, ["diff", "--name-only", "HEAD^1", "HEAD"]);
      const files = diff.code === 0 ? diff.stdout.split("\n").filter(Boolean) : [];
      return {
        status: "merged", commit: rev.stdout.trim(), branch, repoPath,
        touchedClient: files.some((f) => f.startsWith("client/")),
        touchedServer: files.some((f) => f.startsWith("server/") || f === "server.ts"),
        touchedNative: files.some((f) => f.startsWith("desktop-tauri/")),
        landedNotLive: !live, checkoutBranch,
        deliveryDrift: drift,
        realigned,
      };
    }

    /**
     * Brings `origin/main` into the landing checkout, before the branch:
     * fast-forward if the local main is only behind, a merge if it has unpublished
     * work of its own. `skipped` if they do not merge: the conflict is between the
     * local main and origin, not the card's, and the card must not pay for it.
     */
    async function syncLandingBase(cwd: string): Promise<AutoMergeResult | null> {
      if (base === defaultBranch) return null;
      const m = await runGit(cwd, ["merge", "--no-edit", base]);
      if (m.code === 0) return null;
      await runGit(cwd, ["merge", "--abort"]).catch(() => undefined);
      return {
        status: "skipped", code: "base-diverged",
        reason: `'${base}' non si fonde con '${defaultBranch}' locale: ${(m.stderr || m.stdout).trim().slice(-200) || "merge fallito"}. Riconcilia a mano, poi riprova il land`,
      };
    }

    /**
     * Il worktree in cui il ramo è già CHECKOUTATO, se ce n'è uno. `null` = il
     * ramo non è aperto da nessuna parte (l'agente è stato rilasciato e il suo
     * worktree potato), e allora ne serve uno usa-e-getta.
     *
     * Serve perché `git worktree add <path> <branch>` rifiuta un branch già
     * checkoutato altrove: la scelta fra «fondo dove il ramo vive» e «me ne
     * creo uno» non è un'ottimizzazione, è l'unico modo di non fallire.
     */
    let queueAnswer: Promise<AutoMergeResult | null> | undefined; // GitHub asked once per land
    const queueHold = () => (queueAnswer ??= heldByMergeQueue(repoPath, branch, taskId));
    const realignOnMain = () => realignmentFor(
      { repoPath, defaultBranch: base, get branch() { return branch; } },
      (note) => { realigned = note; },
      staticGates, false, queueHold,
    ).realignOnMain();

    /**
     * Un NUMERO di migration rivendicato da due nomi diversi. Torna la ragione
     * da mostrare, o null se non c'e' collisione.
     *
     * La regola non e' scritta qui: sta in shared/migration-numbers.ts, la
     * stessa che esegue `bun run check:migrations`. Prima ne esisteva una copia
     * locale che prendeva il numero con `file.slice(0, 3)`, e sui nomi nuovi a
     * timestamp (`20260812094300-…`) leggeva sempre «202»: ogni ramo che
     * aggiungeva una migration dopo il cambio di nomenclatura collideva con
     * qualunque migration timestamp di main. Misurato la notte del 12/08 su
     * `ddf66270` — il tasto «Landa su main» rifiutava per sempre e l'unica
     * uscita era fondere a mano. Una domanda, una risposta.
     */
    // I nomi grezzi: chi decide cosa sia una collisione e' `findNumberCollisions`
    // in `shared/migration-numbers.ts`, che legge la RUN di cifre davanti al
    // trattino ed esclude del tutto i file col prefisso timestamp.
    //
    // Prima il numero si leggeva qui con `file.slice(0, 3)`, e col prefisso
    // timestamp introdotto il 12/08 ogni migration del 2026 finiva sotto la
    // stessa chiave `202`: bastava che main e il ramo avessero migration
    // diverse perche' il land venisse rifiutato per una collisione
    // inesistente. Costo letto sul posto: 18 turni di agente, $27,50, spesi a
    // rifare lavoro gia' su main. Un cancello che scatta sempre non protegge:
    // si aggira.
    const migrationCollision = () => migrationNumberCollision(runGit, repoPath, branch, mainRef);

    /**
     * The FOREIGN commits - reachable from another local branch - that are NOT
     * on main by content. `[]` = the branch is mixed by ancestry only, and a
     * plain merge publishes nothing main lacks. `null` = git could not say.
     *
     * WHY THE QUESTION EXISTS. "Reachable from another local branch" says the
     * commit MAY not be this card's; it does not say main lacks it. On 05/09/2026
     * a `git pull --rebase` on the shared checkout rewrote the morning's
     * unpushed land merges into linear copies with new shas. Every card
     * branch that had realigned on the old main kept the ORIGINALS: 34 of
     * cozy-vine's 40 commits ahead were shared with five other branches, and
     * a plain merge was clean.
     *
     * Two tests, cheapest first.
     *
     * 1. The PATCH. A replayed commit - a rebase, a `cherry-pick` that met no
     *    conflict - carries the same diff as its original, line numbers apart.
     *    Measured on that branch: original 555ea2616 and its copy 8b733b1fb on
     *    main have the same patch-id. So the diffs of what main gained since
     *    the foreign history left it are fingerprinted once, and a foreign
     *    commit whose fingerprint is among them is on main. `git cherry` cannot
     *    answer this here: the branch has already merged main, so the range it
     *    compares against is empty.
     * 2. The STAGE, for the rest: apply the commit without committing and look
     *    at the index. Nothing staged = the content is on main however it got
     *    there. The ORDER matters: on that branch six of the seventeen foreign
     *    commits failed the pick (main's context had moved) and all six matched
     *    by patch.
     *
     * `cwd` must be a clean checkout of main: the probe resets it after every pick.
     */
    const FOREIGN_PROBE_CAP = 200;
    const MAIN_FINGERPRINT_CAP = 400;
    async function foreignNotOnMain(cwd: string, own: { others: string[] }): Promise<string[] | null> {
      const all = await runGit(cwd, ["rev-list", "--reverse", "--no-merges", `${mainRef}..${branch}`]);
      // Exclusions via stdin: a thousand branches overflow argv on Windows.
      const mine = own.others.length
        ? await runGit(cwd, ["rev-list", "--no-merges", `${mainRef}..${branch}`, "--stdin"], {
            stdin: excludeStdin(own.others),
          })
        : await runGit(cwd, ["rev-list", "--no-merges", `${mainRef}..${branch}`]);
      if (all.code !== 0 || mine.code !== 0) return null;
      const ownSet = new Set(mine.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
      const foreign = all.stdout.split("\n").map((s) => s.trim()).filter((s) => s && !ownSet.has(s));
      if (foreign.length === 0) return [];
      if (foreign.length > FOREIGN_PROBE_CAP) return null;

      // 1. Fingerprints of what main gained since the oldest foreign commit left it.
      const onMain = new Set<string>();
      const base = await runGit(cwd, ["merge-base", mainRef, foreign[0]!]);
      if (base.code === 0 && base.stdout.trim()) {
        const since = await runGit(cwd, ["rev-list", "--no-merges", `${base.stdout.trim()}..${mainRef}`]);
        const shas = since.code === 0 ? since.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
        if (shas.length <= MAIN_FINGERPRINT_CAP) {
          for (const sha of shas) {
            const fp = await patchFingerprint(cwd, sha);
            if (fp) onMain.add(fp);
          }
        }
      }

      let byPatch = 0;
      const missing: string[] = [];
      for (const sha of foreign) {
        const fp = await patchFingerprint(cwd, sha);
        if (fp && onMain.has(fp)) { byPatch++; continue; }
        // 2. The stage.
        const r = await runGit(cwd, ["cherry-pick", "-n", "--allow-empty", sha]);
        const staged = r.code === 0 ? await runGit(cwd, ["diff", "--cached", "--quiet", "HEAD"]) : null;
        await runGit(cwd, ["cherry-pick", "--quit"]).catch(() => undefined);
        await runGit(cwd, ["reset", "--hard", "HEAD"]).catch(() => undefined);
        if (r.code !== 0 || staged === null || staged.code !== 0) missing.push(sha);
      }
      if (missing.length === 0) {
        log(`[automerge] ${taskId}: ${foreign.length} foreign commit(s) on '${branch}' are already on '${mainRef}' (${byPatch} by patch, ${foreign.length - byPatch} by content): plain merge`);
      }
      return missing;
    }

    /**
     * `foreignNotOnMain` on a scratch worktree detached at `cwd`'s current HEAD,
     * never on `cwd` itself. The probe resets its own checkout after every pick
     * (see `foreignNotOnMain`'s docblock): run on a live, shared checkout that
     * would reset away another session's uncommitted work.
     */
    async function foreignNotOnMainIsolated(cwd: string, own: { others: string[] }): Promise<string[] | null> {
      const head = await runGit(cwd, ["rev-parse", "HEAD"]);
      if (head.code !== 0 || !head.stdout.trim()) return null;
      const wtPath = join(scratchDir("land"), scratchId(repoPath));
      await discardWorktree(runGit, repoPath, wtPath);
      const add = await runGit(repoPath, ["worktree", "add", "--detach", wtPath, head.stdout.trim()]);
      if (add.code !== 0) return null;
      try {
        return await foreignNotOnMain(wtPath, own);
      } finally {
        await discardWorktree(runGit, repoPath, wtPath);
      }
    }

    /**
     * The diff of one commit with what a replay changes stripped: blob ids and
     * hunk line numbers. Same idea as `git patch-id`, which cannot be used
     * through `runGit` because it reads its input from stdin.
     */
    async function patchFingerprint(cwd: string, sha: string): Promise<string | null> {
      const r = await runGit(cwd, ["show", "--format=", "--no-color", "--no-ext-diff", sha]);
      if (r.code !== 0) return null;
      return normalizePatch(r.stdout);
    }

    /**
     * A branch whose commits are partly "foreign" and NOT on main is never
     * landed in halves. The land used to cherry-pick the card's commits alone,
     * and "foreign" only means "reachable from another local branch": on 17/11
     * (card 76d3e2ff) the other branches were the card's own earlier node
     * rounds, the pick brought the e2e spec and left out the fix it measured,
     * and the card closed as landed. Git cannot tell "inherited from another
     * session" from "another branch was born from mine", so the land refuses
     * and names the commits it would have dropped; the card goes back to its
     * agent, which knows which are its own and rebases onto main.
     */
    /** Set when the land may only go through the card's pull request: no local merge in its place. */
    let prOnly = false;
    async function partialLandRefused(cwd: string, own: { total: number; mine: number }, missing: string[] | null): Promise<AutoMergeResult> {
      const shown = (missing ?? []).slice(0, 5);
      const lines: string[] = [];
      for (const sha of shown) {
        const r = await runGit(cwd, ["log", "-1", "--format=%h %s", sha]);
        lines.push(r.code === 0 && r.stdout.trim() ? r.stdout.trim() : sha.slice(0, 9));
      }
      const more = missing && missing.length > shown.length ? ` e altri ${missing.length - shown.length}` : "";
      const which = missing === null
        ? "git non ha saputo dire se siano già su main"
        : `${missing.length} non sono su '${defaultBranch}': ${lines.join(" · ")}${more}`;
      return {
        status: "skipped", code: "foreign-commits",
        reason:
          `'${branch}' porta ${own.total - own.mine} commit su ${own.total} raggiungibili anche da altri rami, e ${which}. ` +
          "Atterrare solo gli altri lascerebbe fuori quel lavoro, che può essere della card stessa: non atterro a metà. " +
          `Se sono tuoi, rifai la base del ramo su '${defaultBranch}'; se non lo sono, toglili dal ramo.`,
      };
    }

    return chain(repoPath, async (): Promise<AutoMergeResult> => {
      try {
        // Inside the queue: the fetch touches the repo like any other land operation.
        const fresh = await resolveLandingBaseFresh(runGit, repoPath, defaultBranch);
        base = fresh.ref;
        // Fail closed: a branch measured against a stale trunk looks like it
        // carries every trunk commit this checkout has not seen yet, and the
        // range gates below (own commits, attribution) would blame the agent.
        if (fresh.stale) {
          return {
            status: "skipped", code: "base-unrefreshed",
            reason:
              `base non aggiornata: il fetch di '${base}' non è riuscito (${fresh.fetchError}), e contro una copia vecchia ` +
              `i commit di '${defaultBranch}' non ancora visti sembrerebbero di '${branch}'. Non giudico il ramo: riprovo al prossimo giro`,
          };
        }
        hasLocalMain = (await comparableMain(repoPath, defaultBranch)) === defaultBranch;
        if (!hasLocalMain) {
          // `base` is still the bare name when origin has no such branch either.
          if (base === defaultBranch) {
            return {
              status: "skipped", code: "main-missing",
              reason: `il ramo principale '${defaultBranch}' non esiste né in locale né su origin: non ho niente con cui confrontare '${branch}'`,
            };
          }
          mainRef = base;
        }
        const head = await runGit(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
        const cur = head.stdout.trim();

        // The branch as origin has it, before anything measures it. This checkout
        // may not have it (then `branch-missing` closed the card with nothing
        // landed) or may hold an older tip (then the merge left origin's later
        // commits out). The fetch is non-forced, so it only creates the branch
        // or fast-forwards it; if origin still holds patches we lack (branch
        // diverged, or checked out in a worktree) the land refuses. The remote
        // lanes push the carried branch (`deliveryBranch`, else `priorBranch`)
        // to origin before a run starts from it (`ensureBranchOnOrigin`), so a
        // card that ran elsewhere usually finds its branch there.
        const stale = await fetchBranchFromOrigin(repoPath, branch)
          ?? (delivery?.branch?.trim() && delivery.branch.trim() !== branch ? await fetchBranchFromOrigin(repoPath, delivery.branch.trim()) : null);
        if (stale) return { status: "skipped", code: "branch-stale", reason: stale };

        // A delivered commit this checkout has never seen: the delivery did not
        // arrive (a node bundle that failed to plant records the node's commit and
        // no branch). Landing the branch found here would publish the round
        // BEFORE it, the one a person sent back.
        const delivered = delivery?.commit?.trim() || "";
        if (delivered && (await runGit(repoPath, ["cat-file", "-e", `${delivered}^{commit}`])).code !== 0) {
          return {
            status: "skipped", code: "delivery-absent",
            reason: `il commit consegnato \`${delivered.slice(0, 8)}\` non è in questo checkout: la consegna non è arrivata, e \`${branch}\` è il lavoro di un giro precedente`,
          };
        }

        // Quale ramo si pubblica, e cosa dire se non è lo scatto della consegna.
        // PRIMA di ogni controllo: tutto quello che segue (ahead, commit propri,
        // merge) deve parlare del ramo che atterrerà davvero.
        const landing = await resolveLanding(repoPath, branch, delivery);
        branch = landing.branch;
        drift = landing.drift;

        // The automatic land publishes EXACTLY the commit the bar measured, or
        // nothing: the bar says nothing about a later commit, a branch that fell
        // back to the live worktree's, or a cherry-pick of the card's own share.
        if (delivery?.noRealign) {
          const wanted = delivery.commit?.trim() || "";
          const tip = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]);
          const measured = wanted ? await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${wanted}^{commit}`]) : null;
          const notAsMeasured = (why: string): AutoMergeResult => ({
            status: "skipped", code: "not-as-measured",
            reason: `${why}: l'atterraggio automatico pubblica solo il commit che la barra ha misurato. Guardalo e premi «Landa su main»`,
          });
          if (!delivery.branch?.trim() || branch !== delivery.branch.trim()) {
            return notAsMeasured("il ramo consegnato non esiste più o non è quello che atterrerebbe");
          }
          if (!measured || measured.code !== 0 || tip.code !== 0 || tip.stdout.trim() !== measured.stdout.trim()) {
            return notAsMeasured(`la punta di '${branch}' non è più il commit consegnato (${wanted.slice(0, 8) || "sconosciuto"})`);
          }
          pinnedSha = measured.stdout.trim();
        }

        // Does the branch exist and have commits main doesn't? (Refs are shared
        // across every worktree, so this reads the same from the shared checkout.)
        // "To land" = neither on origin/main nor on the local main (a land not yet published).
        let ahead = await runGit(repoPath, ["rev-list", "--count", `${base}..${branch}`, `^${mainRef}`]);
        if (ahead.code !== 0) {
          // Il ramo non c'è più, e NON vuol dire che il lavoro non sia atterrato:
          // dopo un land riuscito il ramo viene POTATO. Da quel momento ogni
          // tentativo di chiudere la card faceva ripartire un land che non
          // trovava più niente e la rispediva in review. Misurato il 12/08 su
          // `d0777424`: contenuto su main (`c2d20879`, antenato di main), ramo
          // `topics/ardent-grouse` inesistente, e la card rimbalzava a ogni
          // chiusura. Una card che non si può chiudere resta in review a sembrare
          // una decisione che non è.
          //
          // La prova la porta il COMMIT della consegna, che sopravvive al ramo: se
          // è dentro il ramo di destinazione non c'è niente da landare, ed è lo
          // stesso esito di un ramo senza commit propri (il caso qui sotto).
          //
          /* LA PROVA DELLA CONSEGNA, con le STESSE tre domande del dispatch.
           *
           * Era `commitIsIn`, cioe' la sola DISCENDENZA, sotto un commento che
           * dichiarava: «il cancello del dispatch decide sulla STESSA
           * affermazione, e due copie che divergono vorrebbero dire
           * ridispacciare proprio cio' che questo ramo ha appena chiuso».
           * L'intenzione era giusta e la riga non la manteneva: il dispatch
           * passa da `commitStatusFromRepo`, che di domande ne fa TRE —
           * discendenza, la copia ricopiata dal land (stesso autore-data e
           * stesso oggetto), e il CONTENUTO del cambiamento gia' su main.
           *
           * La terza e' quella che mancava, ed e' il caso piu' comune di
           * atterraggio fuori dal land: lo SQUASH. Il lavoro entra in main come
           * un commit solo con un messaggio riscritto, quindi lo sha di
           * consegna non e' antenato di niente e il titolo non compare da
           * nessuna parte. Il dispatch lo riconosceva e non ridispacciava; il
           * land no, e rispediva la card in review con «⚠️ Land NON riuscito».
           *
           * Adesso la domanda e' UNA SOLA per davvero, e sta dove stava gia'.
           *
           * MA NON TUTTE E TRE VALGONO UGUALE, QUI. Le prime due sono prove
           * DIRETTE: quel commit e' dentro main, o su main ce n'e' la copia
           * ricopiata dal land. La terza — «ogni file che il commit tocca e'
           * identico su main» — e' un'inferenza, e ha un caso limite che per
           * l'audit dei worktree e' innocuo e qui no: quando la lista dei file
           * toccati e' VUOTA, «tutti identici» e' vero a vuoto. Per l'audit
           * costa un worktree in piu'; qui costerebbe una card chiusa sul
           * lavoro di qualcuno, cioe' il difetto opposto a quello che si sta
           * riparando.
           *
           * Quindi: la discendenza vale sempre, l'inferenza sul contenuto solo
           * se dei file li abbiamo davvero visti.
           *
           * Trovato provando, e i test avevano ragione DUE volte: prima il caso
           * di sicurezza («commit NON su main») e' diventato rosso perche' il
           * suo git finto non definisce `diff` e «nessuna differenza» passava
           * per «gia' su main»; poi, messa la guardia su tutto, e' diventato
           * rosso il caso opposto («commit dentro main»), che di file non ne
           * elenca e non ne ha bisogno. */
          const sha = delivery?.commit?.trim();
          if (sha) {
            if ((await commitIsIn(repoPath, sha, mainRef, { runGit })) === true) {
              return nothingToLand();
            }
            const toccati = await runGit(repoPath, ["diff", "--name-only", `${sha}^`, sha]);
            const visti = toccati.code === 0 && toccati.stdout.trim().length > 0;
            if (visti && (await commitStatusFromRepo(repoPath, sha, mainRef, runGit)) === "merged") {
              return nothingToLand();
            }
          }
          // LA SECONDA PROVA, per le card che il commit di consegna non ce l'hanno.
          //
          // Il controllo qui sopra è giusto ma pretende `delivery.commit`, e fino
          // al 18/08 quella colonna restava vuota su 9 card su 10 (vedi il fix in
          // `landing-audit.ts`). Senza sha la domanda non si faceva nemmeno: si
          // cadeva dritti su `branch-missing`, cioè su un'accusa.
          //
          // Misurato su `171b787d`: il merge `a89990ecb` è su main da giorni, il
          // ramo `topics/rippling-fort` è stato potato DOPO — e la card è stata
          // rispedita in review DUE VOLTE, ogni volta che qualcuno la chiudeva,
          // con addosso «⚠️ Land NON riuscito». Riaprire una card chiusa è il
          // danno peggiore che questo codice possa fare: dice al reviewer che il
          // suo lavoro non è servito.
          //
          // Il merge che il land scrive porta il NOME della card, non lo pota
          // nessuno, e sopravvive a entrambe le altre maniglie. Si chiede solo
          // qui, dove il ramo NON esiste più: se il ramo è sparito e il merge
          // c'è, non è rimasto niente fuori da main per definizione — nessun
          // lavoro successivo sarebbe raggiungibile. La stessa funzione che usa
          // il drawer per mostrare il diff di un land, non una seconda copia
          // della regola.
          if ((await landedMergeRange(repoPath, taskId, { runGit, mainRef })) !== null) {
            return nothingToLand();
          }
          /* LA TERZA PROVA: il TITOLO della card fra i soggetti di main.
           *
           * Le due prove qui sopra coprono il lavoro atterrato DAL LAND. Non
           * vedono quello atterrato in un altro modo — un merge fatto a mano,
           * un commit diretto, un cherry-pick — dopo il quale il ramo viene
           * potato. Misurato il 2026-08-20 sulla card `14a188b6`: il lavoro era
           * su main dal giorno prima (`654f99501`), senza sha di consegna
           * registrato e senza merge di land da cercare. Il land rifiutava con
           * «branch non trovato», la card tornava in review con un avviso, e
           * l'unico modo di sapere la verita' era andare a cercare a mano un
           * ramo che non esiste.
           *
           * Si chiede SOLO qui, dove il ramo non c'e' piu': se il ramo e'
           * sparito e il lavoro porta il nome della card, non e' rimasto niente
           * fuori da main per definizione — nessun lavoro successivo sarebbe
           * raggiungibile.
           *
           * DUE PRECAUZIONI, perche' il rischio di questa regola e' l'opposto
           * di quello che ripara (chiudere una card il cui lavoro non c'e'):
           *  · `-F`, cioe' alla LETTERA. I titoli di questa board contengono
           *    `(`, `[`, `.` e `->`: come espressione regolare un titolo con
           *    parentesi sbilanciate fa uscire git in errore, e il land direbbe
           *    «non riuscito» per un motivo che non c'entra;
           *  · un titolo VUOTO non chiede niente. `--grep=` con stringa vuota
           *    combacia con QUALSIASI commit, cioe' la regola diventerebbe
           *    «chiudi sempre» — il difetto peggiore dell'insieme. */
          const titolo = (title ?? "").trim();
          if (titolo) {
            const perTitle = await runGit(repoPath, [
              "log", mainRef, "-n", "1", "-F", `--grep=${titolo}`, "--format=%H",
            ]);
            if (perTitle.code === 0 && perTitle.stdout.trim()) {
              return nothingToLand();
            }
          }
          return { status: "skipped", code: "branch-missing", reason: `branch '${branch}' non trovato o non confrontabile con '${mainRef}'` };
        }
        if (ahead.stdout.trim() === "0") {
          return nothingToLand();
        }

        // Squash-merged on GitHub: the branch commits are not ancestors of main,
        // so `ahead` is > 0 even though main already holds the same content. If
        // every real file the branch changed is identical on main there is
        // nothing to land; stop before touching the (possibly dirty) checkout.
        if (await branchContentIsOnMain(repoPath, branch, mainRef, runGit)) {
          console.log(`[task-automerge] ${branch}: content already on ${mainRef} (squash-merged), nothing to land`);
          return nothingToLand();
        }
        // The same squash, after which main kept editing those files: the tip no longer
        // matches, but a commit of main did. Without this the realign below conflicts and
        // pulls a done card back to In Progress (card 360127d1, PR #1106). Asked of `base`,
        // the main the realign merges: the squash lands on origin first.
        if (await branchContentWasOnMain(repoPath, branch, base, runGit)) {
          console.log(`[task-automerge] ${branch}: content already in ${base} history (squash-merged), nothing to land`);
          return { status: "nothing", branch, deliveryDrift: drift };
        }

        // ── Il ramo è INDIETRO? Prima si riallinea, poi si giudica ───────────
        //
        // Ogni cancello qui sotto confronta il ramo con main, e su un ramo
        // vecchio confronta un'istantanea che non esiste più da nessuna parte.
        // Riportare main dentro il ramo è il gesto che rende la domanda sensata,
        // ed è un gesto meccanico quando la fusione è pulita: farlo fare a mano
        // vuol dire che il tasto «Landa su main» resta rotto per sempre su ogni
        // card che aspetta la review più di qualche ora (misurato: main ha
        // guadagnato una migration in mezz'ora la notte del 12/08).
        //
        // DOPO il controllo qui sopra, non prima: se il ramo non porta niente
        // non c'è nessun land da salvare, e riallinearlo sarebbe un merge
        // gratuito su un ramo che sta per essere potato.
        // In the merge queue the merge group decides: no realign, no local gate, no push (5f72fa4e).
        const held = await queueHold();
        if (held) return held;
        if (delivery?.noRealign) {
          // BOTH tips: the merge lands on the LOCAL main, which usually holds
          // commits origin has not seen. A branch that has `origin/main` but not
          // that tip was measured on a tree that is not the one that lands.
          let behind: string | null = null;
          for (const tipRef of new Set([base, mainRef])) {
            const upToDate = await runGit(repoPath, ["merge-base", "--is-ancestor", tipRef, branch]);
            if (upToDate.code !== 0) { behind = tipRef; break; }
          }
          if (behind !== null) {
            return {
              status: "skipped", code: "realign-needed",
              reason:
                `il ramo '${branch}' è indietro su '${behind}' e l'atterraggio automatico non lo riallinea: ` +
                "i check hanno misurato il commit consegnato, non una fusione con main. Guardalo e premi «Landa su main»",
            };
          }
        }
        // With no local main the pull request is merged outside the board, on the head GitHub
        // has: a realign commit made here would never reach it.
        const tipBeforeRealign = (await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`])).stdout.trim();
        const realign = hasLocalMain ? await realignOnMain() : null;
        if (realign) return realign;
        if (realigned) {
          // Il ramo si è mosso: tutto ciò che segue deve contare i commit di
          // ADESSO. Senza questa riletura i cancelli girerebbero sulla misura
          // precedente al merge, cioè su un ramo che non esiste più.
          ahead = await runGit(repoPath, ["rev-list", "--count", `${base}..${branch}`, `^${mainRef}`]);
          if (ahead.code !== 0) {
            return { status: "skipped", code: "branch-missing", reason: `branch '${branch}' non più confrontabile con '${mainRef}' dopo il riallineamento` };
          }
        }

        // ── Numeri di migration: due card in parallelo se li prendono uguali ──
        //
        // `schema_migrations.version` e' CHIAVE PRIMARIA INTERA e il runner fa
        // `if (applied.has(version)) continue` (server/db.ts): salta per NUMERO e
        // in silenzio. Due file `089-*.sql` diversi vogliono dire che il secondo
        // non si applica MAI — nemmeno ai riavvii — mentre il codice che lo
        // presuppone atterra lo stesso. Il guasto non si vede al land: si vede in
        // produzione, come una query su colonne che non esistono.
        //
        // Misurato il 10/08: DUE collisioni in una sera. Con N card in parallelo
        // e' l'esito normale di due migration scritte lo stesso giorno, non la
        // sfortuna di qualcuno — quindi il posto giusto e' un cancello, non la
        // memoria di chi rivede.
        const collision = await migrationCollision();
        if (collision) return { status: "skipped", reason: collision };

        // ── Il branch porta SOLO il lavoro di questo task? ──────────────────
        //
        // Il worktree di una card NASCEVA da `baseRef: "HEAD"` (server.ts), cioè
        // dall'HEAD del checkout CONDIVISO — che quando qualcuno sta lavorando
        // non è main ma il suo branch. Il branch del task ereditava quindi tutti
        // i commit di quella linea, e questo merge li porterebbe su main insieme
        // ai suoi: «Landa su main» pubblicherebbe lavoro non finito di un'altra
        // sessione, con un click che sembra innocuo.
        //
        // Alla radice ora si parte da `main` (`worktree-base-ref.ts`), ma questo
        // controllo RESTA: i rami nati prima portano ancora quell'eredità, il
        // ripiego su HEAD sopravvive nei repo senza `main`, e un worktree in
        // modo `reuse` parte da un branch che l'umano ha scelto.
        //
        // Successo davvero il 2026-08-09: card dispatchata con il checkout su
        // `topics/gruppi-spazi-pulizia`, e il suo branch portava 13 commit che
        // main non aveva, sei dei quali di un'altra sessione viva. Si è visto
        // solo perché il merge è finito in conflitto — fortuna, non progetto.
        //
        // Il discrimine non ha bisogno di ricordare da dove il worktree è nato:
        // un commit EREDITATO è raggiungibile anche da un ALTRO branch locale,
        // uno fatto dentro questo worktree no. Quindi `--not <gli altri branch>`
        // lascia esattamente i commit del task — la sottrazione vive in
        // `own-commits.ts`, perché è la STESSA domanda che si fa la consegna
        // quando registra cosa ha prodotto la card: due copie divergerebbero, e
        // la copia sbagliata è quella che pubblica il lavoro di un altro.
        //
        // Tre risposte, non due. `own-commits.ts` distingue già «verificato: non
        // ne ha» (`0`) da «non contabile» (`null`), e QUI quella distinzione va
        // tenuta: il land ha un solo modo di dire «non faccio niente» e finché
        // ci finiscono dentro sia «è già tutto su main» sia «non so quali siano
        // i suoi», la card resta in Done in entrambi i casi. Il secondo è il
        // caso in cui il codice NON è su main.
        //
        //   · `null`  — git non ha risposto: non si tocca niente (`unisolable`).
        //   · `0` con il branch AVANTI — la sottrazione ha tolto tutto, cioè
        //     ogni commit del ramo è raggiungibile anche da un altro ramo
        //     locale. Normalissimo (un ramo nato da un altro, due card vicine),
        //     e NON vuol dire «niente da portare»: vuol dire che di quel ramo
        //     non si sa cosa sia suo (`unisolable`). «Niente da portare» è
        //     `ahead === 0`, ed è già uscito sopra come `nothing`.
        //   · `0 < mine < total` — si sa, ed è misto: `foreign-commits`.
        //
        // A mixed branch is merged whole when its foreign commits are already on
        // main by content, and refused otherwise (`partialLandRefused`). Landing
        // the card's commits alone was tried and lost the card's own fix on
        // 17/11: "foreign" only means "reachable from another branch".
        /** Set when the branch also carries commits reachable from other branches. */
        let onlyOwn: { total: number; mine: number; others: string[] } | null = null;
        let ownRefs: string[] = [];
        try { ownRefs = deps.ownBranches?.(taskId) ?? []; } catch { ownRefs = []; }
        ownRefs = [...ownRefs, ...(declared?.ownRefs ?? [])];
        let others = await otherLocalBranches(repoPath, branch, {
          mainRef: base, runGit, ownRefs,
          // Rounds of this card whose delivery never entered review are not registered on it.
          ownRefPrefixes: [`claude/card-${taskId.slice(0, 8)}-`],
        });
        /**
         * «Which commits are this card's?» is never asked back to the agent when its pull request
         * is open and green on this very tip: the card is approved, so GitHub merges that head.
         * From then on nothing is merged locally (`prOnly`): only what the pull request's CI saw.
         */
        const landsByPullRequest = async (): Promise<boolean> => {
          const head = await greenPullRequestHead(repoPath, branch, tipBeforeRealign);
          if (!head) return false;
          prOnly = true;
          // A realign commit made just now is not on the pull request: its head is what lands.
          pinnedSha = head;
          return true;
        };
        if (others === null && (await landsByPullRequest())) others = [];
        if (others === null) {
          return {
            status: "skipped", code: "unisolable",
            reason:
              `non ho potuto elencare i branch di '${repoPath}', quindi non so quali commit di '${branch}' siano di questa card: ` +
              "non pubblico un ramo che potrebbe portare lavoro di un'altra sessione",
          };
        }
        // With no other local branch there is nothing to subtract and the gate
        // below is skipped, but the own-commit count still leaves out the pruning
        // residue commit while the merge carries it. The automatic land publishes
        // the measured tree only, so it compares the two counts either way.
        if (others.length === 0 && delivery?.noRealign && !prOnly) {
          const mine = await countOwnCommits(repoPath, branch, { mainRef: base, runGit, others });
          const total = Number(ahead.stdout.trim());
          if (mine === null || !Number.isFinite(total) || total !== mine) {
            return {
              status: "skipped", code: "not-as-measured",
              reason:
                `'${branch}' porta commit che non risultano suoi (${mine === null ? "conteggio non leggibile" : `${total - mine} su ${total}`}, ad esempio un residuo di potatura): ` +
                "l'albero che atterrerebbe non è quello misurato. Guardalo e premi «Landa su main»",
            };
          }
        }
        if (others.length > 0) {
          const mine = await countOwnCommits(repoPath, branch, { mainRef: base, runGit, others });
          const total = Number(ahead.stdout.trim());
          if ((mine === null || (total > 0 && mine === 0)) && (await landsByPullRequest())) {
            // The whole range lands, so the attribution gate below reads all of it.
            others = [];
          } else if (mine === null) {
            return {
              status: "skipped", code: "unisolable",
              reason: `git non ha saputo dire quali dei commit di '${branch}' siano di questa card: non pubblico un ramo che non so leggere`,
            };
          }
          if (!prOnly && Number.isFinite(total) && total > 0 && mine === 0) {
            return {
              status: "skipped", code: "unisolable",
              reason:
                `il branch '${branch}' porta ${total} commit che '${base}' non ha, ma togliendo quelli raggiungibili dagli altri ` +
                `${others.length} branch locali non ne resta NESSUNO: non è «niente da portare» (quello sarebbe zero commit avanti), ` +
                "è «non so quali siano i suoi». Succede quando il ramo della card è raggiungibile anche da un altro ramo. " +
                `Guarda con \`git log --oneline ${base}..${branch}\`, poi cancella il ramo di troppo o cherry-picka a mano`,
            };
          }
          if (!prOnly && mine !== null && Number.isFinite(total) && total > mine) {
            // Mixed by ancestry: whether it is mixed by CONTENT is asked on a
            // clean main checkout, right before the merge (`foreignNotOnMain`).
            onlyOwn = { total, mine, others };
            if (delivery?.noRealign && !(await landsByPullRequest())) {
              return {
                status: "skipped", code: "not-as-measured",
                reason:
                  `'${branch}' porta anche commit di altre card (${total - mine} su ${total}): per atterrare solo i suoi andrebbero ` +
                  "ricopiati, e il risultato non sarebbe l'albero misurato. Guardalo e premi «Landa su main»",
              };
            }
          }
        }

        // Attribution gate (LAND-13): the commits this card would publish must
        // not credit an assistant nor carry a foreign author.
        const attributionExclude = others.map((o) => (o.startsWith("refs/") ? o : `refs/heads/${o}`));
        const fixed = await findOrResignViolations(repoPath, branch, base, attributionExclude, runGit);
        const violations = fixed.violations;
        if (fixed.newTip && pinnedSha) pinnedSha = fixed.newTip;
        if (violations === null) {
          return {
            status: "skipped", code: "unisolable",
            reason: `git non ha saputo leggere gli autori e i messaggi dei commit di '${branch}': non pubblico un ramo che non so leggere`,
          };
        }
        if (violations.length > 0) {
          const list = violations.slice(0, 5).map((v) => `${v.sha}: ${v.why}`).join("; ");
          return {
            status: "skipped", code: "attribution",
            reason: `${violations.length} commit di '${branch}' con attribuzione non voluta (${list}). Nessuna riscrittura automatica: ricrea quei commit sul ramo`,
          };
        }

        /** The automatic land's last look (`landing-last-look.ts`), a moment before the merge. */
        const lookBeforeMerge = async (cwd: string): Promise<AutoMergeResult | null> => {
          if (!delivery?.noRealign || !pinnedSha) return null;
          const stop = await lastLook({ runGit, cwd, branch, pinned: pinnedSha, beforeMerge: delivery.beforeMerge });
          return stop ? { status: "skipped", code: stop.code, reason: stop.reason } : null;
        };
        /** What the merge is given: the measured sha when there is one, otherwise the branch. */
        const mergeRef = () => pinnedSha ?? branch;


        /** Files that conflict when `tip` merges into main, read without touching any tree (`git merge-tree`). Empty when git cannot tell. */
        async function conflictFilesWithMain(cwd: string, tip: string): Promise<string[]> {
          await runGit(cwd, ["fetch", "origin", defaultBranch]).catch(() => undefined); // main moved on GitHub: the local copy is the old one
          for (const base of [`origin/${defaultBranch}`, defaultBranch]) {
            const r = await runGit(cwd, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, tip]).catch(() => null);
            if (!r || r.code !== 1) continue;
            const lines = r.stdout.split("\n");
            const blank = lines.indexOf("");
            return lines.slice(1, blank === -1 ? undefined : blank).map((l) => l.trim()).filter(Boolean);
          }
          return [];
        }

        /**
         * Reuses the branch's open pull request so GITHUB merges it (its own
         * auto-merge, a merge commit), instead of merging locally and pushing a
         * tree a `pull_request` run never tested (`tree-verdict`,
         * scripts/ci-changes.ts, would make main rerun the whole CI on that push).
         * Only tried when the pull request's head IS the commit this land means
         * to merge (the pinned sha, or the local branch tip): a realign commit
         * only the local branch has would be lost, or leave the pull request
         * in conflict until the deadline while it holds the repo's queue.
         *
         * `cwd` ends up fast-forwarded onto GitHub's merge commit on success,
         * same as a successful local `git merge` leaves it on the merge commit.
         */
        type MergeRefusal =
          | { ok: false; conflictFiles: string[] }
          | { ok: false; mergeConflictFiles: string[] }
          | { ok: false; reason: string; waiting?: boolean; note?: string; code?: LandSkipCode };
        async function mergeBranchHere(cwd: string): Promise<{ ok: true; viaPr?: boolean } | MergeRefusal> {
          const tip = pinnedSha ?? (await runGit(cwd, ["rev-parse", "--verify", `${branch}^{commit}`])).stdout.trim();
          // No local main: the repo merges by its own procedure, which may check more than GitHub
          // does, so the board merges nothing, here or on GitHub. The card waits.
          if (!hasLocalMain) {
            const script = "scripts/unisci-se-verde.sh";
            const hasScript = (await runGit(cwd, ["cat-file", "-e", `${base}:${script}`])).code === 0;
            return {
              ok: false, waiting: true,
              reason: `il checkout non ha '${defaultBranch}' in locale e '${branch}' porta commit che non sono su '${base}': ` +
                `la board non unisce. Unisci la sua pull request con la procedura del repo${hasScript ? ` (${script})` : ""}, ` +
                "poi premi di nuovo «Landa su main»",
            };
          }
          if (tip) {
            // GitHub writes this merge commit, so the repo's pre-push never sees it: ask the hook first.
            const refused = await mergeMessageRefused(cwd, tip, mergeMsg).catch(() => true);
            const mergeMessage = refused ? `merge task ${taskId}` : mergeMsg;
            const viaPr = await landViaPr({ cwd, branch, mergeMessage, expectedHead: tip }, gh());
            if (viaPr.status === "merged") {
              if (viaPr.baseMoved) {
                // Said in the thread: the tree is not the one the pull request tested, so main will rerun the CI.
                realigned = `merged on a new base: main moved from ${viaPr.baseMoved.expected.slice(0, 9)} to ${viaPr.baseMoved.actual.slice(0, 9)} while GitHub waited, so the merged tree is not the tested one and main will rerun the CI`;
              }
              return { ok: true, viaPr: true };
            }
            if (viaPr.status === "waiting-ci") {
              // Auto-merge stays on: GitHub merges at the verdict, the next land finds it merged. The queue is not held.
              return { ok: false, reason: `in attesa della CI della PR #${viaPr.pr}: il land si riprende al verdetto e arma l'unione solo col verde`, waiting: true };
            }
            if (viaPr.status === "ci-not-green") {
              // Never a local merge in its place: that would put the red (or untested) tree on main (06/12, #2541).
              return { ok: false, reason: `la CI della PR #${viaPr.pr} non è verde (rossa, annullata o senza check): niente merge, né su GitHub né in locale` };
            }
            if (viaPr.status === "queued") {
              // Merge queue on main: GitHub merges it after the queue's own CI; the next land finds it merged and fast-forwards. A re-enqueue after a dequeue is said on the card.
              return { ok: false, reason: `PR #${viaPr.pr} in merge queue: la card atterra quando GitHub la unisce`, waiting: true, note: viaPr.requeued && requeueNote(viaPr.pr, viaPr.requeued) };
            }
            // Not knowing whether main has a queue is never "no queue": no local merge, no push, retry later.
            if (viaPr.status === "queue-unknown") log(`[automerge] land-via-pull-request queue-unknown for ${taskId}: ${viaPr.reason}`);
            if (viaPr.status === "queue-unknown") return { ok: false, reason: viaPr.reason, waiting: true };
            if (viaPr.status === "failed") {
              log(`[automerge] land-via-pull-request failed for ${taskId}: ${viaPr.reason}`);
              // Behind a merge queue a local merge could never reach origin: the failure goes back to the card.
              if (viaPr.conflict) return { ok: false, conflictFiles: await conflictFilesWithMain(cwd, tip) };
              if (viaPr.noLocalMerge) return { ok: false, reason: viaPr.reason, ...(viaPr.ownRed ? { code: "merge-group-red" as const } : {}) };
              // Only a real conflict reported by GitHub stops the land; any other refusal (a repo setting, gh answering oddly) falls back to the local merge.
              if (GITHUB_CONFLICT.test(viaPr.reason)) return { ok: false, reason: viaPr.reason };
              realigned = `GitHub did not take the pull request (${viaPr.reason.slice(0, 200)}), so the land merged locally and main will rerun the CI`;
            }
            // "no-pr", "head-differs", "base-differs", "main-ahead" or a refusal: nothing GitHub can merge as is, fall through to the local merge.
          }
          if (prOnly) {
            return {
              ok: false, code: "pull-request-land-failed",
              reason: `'${branch}' porta commit che non risultano solo di questa card, quindi atterra solo dalla sua pull request, e GitHub adesso non l'ha presa${realigned ? ` (${realigned})` : ""}. Riprova il land`,
            };
          }
          const merge = await runGit(cwd, ["merge", "--no-ff", "-m", mergeMsg, mergeRef()]);
          if (merge.code === 0) return { ok: true };
          // Read BEFORE the abort, which clears the unmerged entries.
          const unmerged = await runGit(cwd, ["diff", "--diff-filter=U", "--name-only"]);
          const files = unmerged.code === 0 ? unmerged.stdout.split("\n").map((f) => f.trim()).filter(Boolean) : [];
          await runGit(cwd, ["merge", "--abort"]).catch(() => undefined);
          if (files.length > 0) return { ok: false, mergeConflictFiles: files };
          const said = (merge.stderr || merge.stdout).trim().slice(-300) || `git merge exited ${merge.code}`;
          log(`[automerge] local merge failed with no unmerged file for ${taskId}: ${said}`);
          return { ok: false, code: "merge-failed", reason: `the merge into '${defaultBranch}' failed with no conflicting file, nothing was landed: ${said}` };
        }

        /** What the land answers when `mergeBranchHere` did not merge. */
        function refusedMerge(refusal: MergeRefusal): AutoMergeResult {
          if ("conflictFiles" in refusal) return { status: "conflict", branch, conflictFiles: refusal.conflictFiles };
          if ("mergeConflictFiles" in refusal) return { status: "conflict", branch, mergeConflictFiles: refusal.mergeConflictFiles };
          const { reason, note, waiting, code } = refusal;
          return { status: "skipped", code: code ?? (waiting ? "pull-request-waiting-ci" : "pull-request-land-failed"), reason, ...(note ? { note } : {}) };
        }

        /** The skipped result for a live checkout that cannot take the card now (the refusals of `land-carry.ts`). */
        function skippedByLiveWork(cwd: string, refusal: Extract<AdvanceResult, { ok: false }>, photo: string): AutoMergeResult {
          const files = refusal.files.slice(0, 5).join(", ");
          const reason = refusal.code === "untracked-collision"
            ? `il checkout ${cwd} ha un file non tracciato (${files}) dove la card ne aggiunge uno: spostalo o toglilo, poi riprova (il lavoro non committato è salvato in ${photo})`
            : refusal.code === "dirty-overlap"
              ? `il checkout ${cwd} ha modifiche non committate (${files}) a file che il land cambia e che non si fondono con la card. Il lavoro è salvato in ${photo}; non è un conflitto del ramo: fai commit di quei file, o lasciali, poi riprova${refusal.detail ? ` (${refusal.detail})` : ""}`
              : `il checkout ${cwd} non si è lasciato portare avanti col lavoro non committato${files ? ` (${files})` : ""}: ${refusal.detail || "git ha rifiutato"} (lavoro salvato in ${photo})`;
          return { status: "skipped", code: refusal.code, reason };
        }

        /**
         * Land in a live checkout that holds work the merge must not fold in (staged
         * files, an edit to a file the merge changes, an untracked file in its way),
         * without the shared stash (`land-carry.ts`): the work is photographed in a
         * ref, the merge is built in a throwaway worktree detached at the live HEAD,
         * and the live folder only fast-forwards to it. `synced` = the landing base
         * is already in `cwd`'s HEAD.
         */
        async function landCarrying(cwd: string, checkoutBranch: string, live: boolean, synced: boolean): Promise<AutoMergeResult> {
          const photo = await photographWork(runGit, cwd, taskId);
          if (!photo) {
            return { status: "skipped", code: "dirty-checkout", reason: `il checkout ${cwd} è su '${defaultBranch}' con lavoro non committato e non sono riuscito a metterlo al sicuro prima di toccarlo: fai commit o pulisci, poi riprova` };
          }
          const head = await runGit(cwd, ["rev-parse", "HEAD"]);
          if (head.code !== 0 || !head.stdout.trim()) {
            return { status: "skipped", code: "dirty-checkout", reason: `il checkout ${cwd} è su '${defaultBranch}' con lavoro non committato (salvato in ${photo}) e git non ha saputo dire dov'è HEAD` };
          }
          const wtPath = join(scratchDir("land"), scratchId(repoPath, "carry", cwd));
          await discardWorktree(runGit, repoPath, wtPath);
          const add = await runGit(repoPath, ["worktree", "add", "--detach", wtPath, head.stdout.trim()]);
          if (add.code !== 0) {
            return { status: "skipped", code: "worktree-add-failed", reason: `impossibile creare il worktree di land: ${(add.stderr || add.stdout).trim().slice(-200) || "git worktree add fallito"}` };
          }
          try {
            if (!synced) {
              const diverged = await syncLandingBase(wtPath);
              if (diverged) return diverged;
            }
            if (onlyOwn) {
              const missing = await foreignNotOnMain(wtPath, onlyOwn);
              if ((missing === null || missing.length > 0) && !(await landsByPullRequest())) return await partialLandRefused(wtPath, onlyOwn, missing);
            }
            const stopped = await lookBeforeMerge(wtPath);
            if (stopped) return stopped;
            // BEFORE any merge: `mergeBranchHere` may merge a pull request on GitHub, which cannot be undone,
            // and the live folder refusing afterwards would leave the card's code on main with the land "skipped".
            const precheck = await precheckLiveCheckout(runGit, cwd, mergeRef());
            if (!precheck.ok) return skippedByLiveWork(cwd, precheck, photo);
            const merged = await mergeBranchHere(wtPath);
            if (!merged.ok) return refusedMerge(merged);
            // Rewritten HERE, before the live folder moves: an amend in the live one would fold its staged files in.
            if (!merged.viaPr) await neutralizeRefusedMergeMessage(wtPath, `merge task ${taskId}`).catch(() => false);
            const tip = await runGit(wtPath, ["rev-parse", "HEAD"]);
            if (tip.code !== 0 || !tip.stdout.trim()) {
              return { status: "skipped", code: "dirty-checkout", reason: `git non ha saputo dire il commit del merge; il lavoro non committato di ${cwd} è salvato in ${photo}` };
            }
            const moved = await advanceLiveCheckout(runGit, cwd, tip.stdout.trim());
            if (!moved.ok) return skippedByLiveWork(cwd, moved, photo);
            if (moved.kept?.length) log(`[automerge] ${taskId}: ${moved.kept.join(", ")} rewritten in ${cwd} during the land; their earlier live edits are in ${photo}`);
            // The merge commit is already neutral: finishing must not amend the live folder.
            return await finishMerged(cwd, live, checkoutBranch, true);
          } finally {
            await discardWorktree(runGit, repoPath, wtPath);
          }
        }

        // Fast path: the shared checkout is ALREADY on main → merge in place, so a
        // hot-reload/rebuild makes the landing live immediately. Requires a clean
        // tree: never fold a concurrent session's WIP into the merge.
        //
        // TRACKED ONLY, and it is the whole point of the flag. A bare
        // `status --porcelain` also lists untracked files, which a merge never
        // folds into anything: git itself refuses the merge if one of them would
        // be overwritten, and otherwise leaves it exactly where it is. Counting
        // them turned any stray file in the owner's own checkout into a
        // permanent, silent stop for EVERY land on the board — on 17/09/2026 the
        // two files holding the door shut were a spreadsheet dropped in the repo
        // root and another session's openspec folder, neither of which the merge
        // would have touched.
        // Merge in a checkout that already has the default branch open and live.
        const mergeInOpenCheckout = async (cwd: string, checkoutBranch: string, live: boolean): Promise<AutoMergeResult> => {
          // A staged change would be folded into the merge commit, so the merge is not built here:
          // with staged files, a file the merge changes that is also edited, or an untracked file in
          // the way, the work is photographed and the merge is built in a throwaway worktree (`landCarrying`).
          const staged = await runGit(cwd, ["diff", "--cached", "--name-only"]);
          const stagedFiles = staged.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
          let carry = stagedFiles.length > 0;
          if (!carry) {
            const diverged = await syncLandingBase(cwd);
            if (diverged) return diverged;
            // Unstaged edits stay where they are unless the merge would change the same file.
            const modified = await runGit(cwd, ["diff", "--name-only"]);
            const modifiedFiles = modified.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
            const untracked = await runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
            const untrackedFiles = untracked.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
            if (modifiedFiles.length > 0 || untrackedFiles.length > 0) {
              const incoming = await runGit(cwd, ["diff", "--name-only", `HEAD...${mergeRef()}`]);
              const incomingFiles = new Set(incoming.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
              const overlap = incoming.code !== 0 ? modifiedFiles : modifiedFiles.filter((f) => incomingFiles.has(f));
              carry = overlap.length > 0 || untrackedFiles.some((f) => incomingFiles.has(f));
            }
          }
          if (carry) return landCarrying(cwd, checkoutBranch, live, stagedFiles.length === 0);
          // Mixed by ancestry is not mixed by content: see `foreignNotOnMain`.
          // `cwd` here is a live, shared checkout (it may hold another session's
          // uncommitted edits, just allowed through above): the probe runs on an
          // isolated worktree instead, never on `cwd` itself.
          if (onlyOwn) {
            const missing = await foreignNotOnMainIsolated(cwd, onlyOwn);
            if ((missing === null || missing.length > 0) && !(await landsByPullRequest())) return partialLandRefused(cwd, onlyOwn, missing);
          }
          const stopped = await lookBeforeMerge(cwd);
          if (stopped) return stopped;
          // --no-ff keeps a merge commit so the landing is auditable even for a FF.
          const merged = await mergeBranchHere(cwd);
          if (merged.ok) return finishMerged(cwd, live, checkoutBranch, merged.viaPr);
          return refusedMerge(merged);
        };
        if (cur === defaultBranch) return mergeInOpenCheckout(repoPath, cur, true);

        // The default branch may be open in a SIBLING worktree of this repo (this
        // path is a worktree parked on another branch). `git worktree add` refuses
        // a branch checked out elsewhere, and moving the ref under that worktree
        // would leave its index behind: merge where the branch lives.
        const listed = await runGit(repoPath, ["worktree", "list", "--porcelain"]);
        let openAt: string | null = null;
        if (listed.code === 0) {
          for (const block of listed.stdout.split(/\n\s*\n/)) {
            const lines = block.split("\n");
            const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length).trim();
            if (path && lines.some((l) => l.trim() === `branch refs/heads/${defaultBranch}`)) { openAt = path; break; }
          }
        }
        // The live checkout (repoPath) stays on `cur`: the landing is on main but not live.
        if (openAt) return mergeInOpenCheckout(openAt, cur || "detached HEAD", false);

        // The shared checkout is parked on a dev branch (a live session). Land in a
        // throwaway worktree pinned to main: the shared `main` ref advances, the dev
        // branch is untouched, nobody's branch has to move. The landing is on main
        // but NOT running yet (the live server serves `cur`) → landedNotLive.
        const wtPath = join(scratchDir("land"), scratchId(repoPath));
        // Clear any leftover from a previous crashed land before re-adding.
        await discardWorktree(runGit, repoPath, wtPath);
        // `worktree add <path> main` would CREATE a missing local main from origin's: detach instead.
        const add = await runGit(repoPath, hasLocalMain ? ["worktree", "add", wtPath, defaultBranch] : ["worktree", "add", "--detach", wtPath, base]);
        if (add.code !== 0) {
          return { status: "skipped", code: "worktree-add-failed", reason: `impossibile creare il worktree di land su '${defaultBranch}': ${(add.stderr || add.stdout).trim().slice(-200) || "git worktree add fallito"}` };
        }
        try {
          const diverged = await syncLandingBase(wtPath);
          if (diverged) return diverged;
          if (onlyOwn) {
            const missing = await foreignNotOnMain(wtPath, onlyOwn);
            if ((missing === null || missing.length > 0) && !(await landsByPullRequest())) return await partialLandRefused(wtPath, onlyOwn, missing);
          }
          const stopped = await lookBeforeMerge(wtPath);
          if (stopped) return stopped;
          const merged = await mergeBranchHere(wtPath);
          if (merged.ok) return await finishMerged(wtPath, /*live*/ false, cur || "detached HEAD", merged.viaPr);
          return refusedMerge(merged);
        } finally {
          await discardWorktree(runGit, repoPath, wtPath);
        }
      } catch (e) {
        log(`[automerge] tryMerge failed for ${taskId}`, e);
        // Best-effort cleanup, then report as a skip so the approve never breaks.
        await runGit(repoPath, ["merge", "--abort"]).catch(() => undefined);
        return { status: "skipped", code: "internal-error", reason: `errore interno durante il merge: ${e instanceof Error ? e.message : String(e)}` };
      }
    });
  }

  /**
   * Rebuild the served client bundle after a landing that touched client/.
   * Rides the same per-repo queue as tryMerge, so a build never overlaps a
   * merge (or another build) on the same checkout.
   */
  /**
   * Rebuild the client after a landing, and CHECK WHAT CAME OUT.
   *
   * The exit code is not the artifact. On 29/08, after three back-to-back
   * lands, `public/assets/` was empty and `public/index.html` gone: the build
   * had been killed between the wipe and the write (the server restarts, which
   * a land itself can trigger). The card said "landed", the gates were green,
   * and the only broken thing was what people see. The next land did not
   * notice either, because it looks at the branch, not at the artifact.
   *
   * So: build, look at `public/`, and if it is not servable rebuild ONCE. If it
   * is still broken the answer is non-zero, with the reason, and the card says
   * so instead of closing in silence.
   */
  async function buildClient(repoPath: string): Promise<BuildOutcome> {
    return chain(repoPath, async () => {
      const publicDir = join(repoPath, "public");
      let res = await runBuild(repoPath);
      let broken = verifyBundle(publicDir);
      if (res.code === 0 && !broken) return { ...res, artifact: null };
      log(`[land] client bundle not servable after build (${broken ?? `exit ${res.code}`}), rebuilding once`);
      res = await runBuild(repoPath);
      broken = verifyBundle(publicDir);
      if (res.code === 0 && !broken) return { ...res, artifact: null };
      return {
        ...res,
        // An exit-0 build that produced nothing must not answer 0.
        code: res.code === 0 ? 2 : res.code,
        artifact: broken,
      };
    });
  }

  /**
   * Run `fn` only after every git operation currently queued on `repoPath`
   * has drained. Used to schedule the post-landing self-restart: an exit that
   * fires while a LATER approval's merge is mid-flight would leave the main
   * checkout mid-merge.
   */
  function whenIdle(repoPath: string, fn: () => void): void {
    void chain(repoPath, async () => { fn(); });
  }

  /**
   * The checkout a land would merge into, resolved the same way `tryMerge`
   * resolves it, but with no git run at all: a cheap read for a caller that
   * only needs to ask main a question BEFORE deciding whether a merge should
   * even happen.
   */
  function resolveRepoPath(taskId: string): string | null {
    const choice = chooseMergeTarget(deps.resolveTaskMerge(taskId), deps.declaredDelivery?.(taskId) ?? null, deps.defaultBranchOf);
    return choice.target?.repoPath ?? null;
  }

  /**
   * The head of the card's MERGED pull request when it is, or descends from,
   * `sha`; `null` otherwise. A squash leaves main with none of the branch's
   * commits, and the branch may be deleted after it: the pull request is then
   * the only witness left (cards 9bffca9a, 2e686774, bff04b52, 13/12). Every
   * own ref of the card is asked; GitHub silent, an open PR or a foreign head
   * keep `null`, so the land refuses as before.
   */
  async function landedPullRequestProof(taskId: string, sha: string): Promise<string | null> {
    const declared = deps.declaredDelivery?.(taskId) ?? null;
    const repo = resolveRepoPath(taskId) ?? declared?.repoPath?.trim() ?? null;
    if (!repo || !sha) return null;
    const branches = [...new Set([declared?.branch ?? "", ...(declared?.ownRefs ?? [])].map((b) => b.trim()).filter(Boolean))];
    for (const branch of branches) if (await mergedPullRequestCarriesOn(repo, branch, sha)) return branch;
    return null;
  }

  /** The checkout a land would use, falling back to the project's own when the branch is gone. */
  function landRepoPath(taskId: string): string | null {
    return resolveRepoPath(taskId) ?? deps.declaredDelivery?.(taskId)?.repoPath?.trim() ?? null;
  }

  return { tryMerge, buildClient, whenIdle, realign, resolveRepoPath, landRepoPath, landedPullRequestProof };
}

export type TaskAutoMerge = ReturnType<typeof createTaskAutoMerge>;


/**
 * Come `worktreeRealDirt`, ma dice anche SE ha potuto guardare.
 *
 * `worktreeRealDirt` collassa due fatti diversi nella stessa risposta: «l'albero
 * è pulito» e «non sono riuscito a chiederlo». Per il cancello della review va
 * bene fallire aperto — un singhiozzo di git non deve bloccare una consegna. Per
 * il GC no: lì la stessa risposta vuota diventa il permesso di CANCELLARE una
 * cartella che, per quel che ne sappiamo, contiene l'unica copia di un lavoro.
 * Un `git status` che esce non-zero (repo bloccato da un index.lock, filesystem
 * che non risponde, cartella smontata a metà) apriva il reap invece di fermarlo.
 *
 * Chi distrugge usa questa e tratta `ok: false` come sporco; chi solo consiglia
 * continua a usare `worktreeRealDirt`.
 *
 * `unregistered` is the third state, and not just any `ok: false`: the folder
 * has a `.git` FILE pointing at a `.git/worktrees/<name>` that no longer
 * exists. There `git status` exits 128 forever, not for a hiccup: the probe
 * will never answer, and treating it as "dirty" keeps the folder for good.
 * Measured on 2026-09-03 on `sage-well`: 137 MB for a task closed and already
 * on main, with a false diagnosis written on the card ("uncommitted changes",
 * "detached HEAD").
 */
/**
 * Stages the rewritten files and folds them into the merge commit. Refuses
 * (false) when `cwd` is not the root of its own repo, so a worktree that lost
 * its `.git` never stages the repo above it.
 */
export async function amendWithStagedRewrite(cwd: string, runGit: (cwd: string, args: string[]) => Promise<GitRunResult> = defaultRunGit): Promise<boolean> {
  if (!(await isOwnGitRoot(cwd))) return false;
  const add = await runGit(cwd, ["add", "-A"]);
  if (add.code !== 0) return false;
  await runGit(cwd, ["commit", "--amend", "--no-edit"]);
  return true;
}

export interface WorktreeDirtProbe {
  ok: boolean;
  paths: string[];
  /** The folder's git registration is lost: it is no longer a checkout. */
  unregistered?: boolean;
  /** The folder has no `.git` at all: reported as broken, never read through a parent repo. */
  noGit?: boolean;
}

export async function worktreeDirtProbe(
  path: string,
  runGit: (cwd: string, args: string[]) => Promise<GitRunResult> = defaultRunGit,
): Promise<WorktreeDirtProbe> {
  // Only the FILESYSTEM fact, deliberately: a `git status` answering "not a
  // git repository" also covers a folder with no `.git` at all, and that one
  // may hold the only copy of whatever is inside. It stays illegible, i.e.
  // dirty. The dangling `gitdir:` pointer is the one shape that cannot be a
  // checkout any more and that every failed `worktree remove` leaves behind.
  if (worktreeRegistrationLost(path)) return { ok: false, unregistered: true, paths: [] };
  if (worktreeHasNoGit(path)) {
    console.warn(`[worktree] ${path} has no .git: broken worktree, left untouched`);
    return { ok: false, noGit: true, paths: [] };
  }
  let st: GitRunResult;
  try {
    st = await runGit(path, ["status", "--porcelain"]);
  } catch {
    return { ok: false, paths: [] };
  }
  if (st.code !== 0) return { ok: false, paths: [] };
  return { ok: true, paths: realDirtPaths(st.stdout) };
}

/**
 * A commit's diff with what a clean replay changes removed: the `index` blob
 * ids and the line numbers in hunk headers. Two commits with the same
 * normalised diff carry the same change (the `git patch-id` idea, in-process).
 *
 * The sections of GENERATED baselines are dropped as well. They are derived
 * files rewritten by a script, so they carry no work of their own, and they
 * are exactly what a replay changes: on 05/09/2026 commit 147a805ce and its
 * copy on main differed in nothing but `identifier-language-baseline.json`,
 * whose hunk the rebase had folded into a regenerated file - and that one
 * mismatch would have sent the whole branch back down the selective path.
 *
 * Empty diffs return null: an empty commit proves nothing about main.
 */
export function normalizePatch(diff: string): string | null {
  const out: string[] = [];
  let skipping = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      const path = /^diff --git a\/(.+?) b\//.exec(l)?.[1] ?? "";
      skipping = path in GENERATED_BASELINES;
    }
    if (skipping || l.startsWith("index ")) continue;
    out.push(l.startsWith("@@") ? "@@" : l);
  }
  const text = out.join("\n").trim();
  return text ? text : null;
}

/**
 * Paths with REAL uncommitted changes in `path` (tracked modifications plus
 * non-junk untracked files). Empty array = the worktree's work is fully
 * committed (or the status call failed — the caller must not hard-fail on a
 * git hiccup). Used as the structural review gate: an agent that "delivers"
 * with work still sitting uncommitted in its worktree gets a 409 coaching it
 * to commit first — the failure mode prompts alone never fixed.
 *
 * FALLISCE APERTO di proposito, ed e' il motivo per cui chi CANCELLA non deve
 * usarla: per quello c'e' `worktreeDirtProbe`, che distingue «pulito» da «non
 * ho potuto guardare».
 */
export async function worktreeRealDirt(
  path: string,
  runGit: (cwd: string, args: string[]) => Promise<GitRunResult> = defaultRunGit,
): Promise<string[]> {
  const probe = await worktreeDirtProbe(path, runGit);
  return probe.paths;
}
