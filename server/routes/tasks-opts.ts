/**
 * The options the tasks router is built with (host wiring and test seams).
 */
import type { MoveToTrash } from "../lib/trash";
import type { AIProvider } from "../providers";
import type { ProvidersSnapshot } from "../../shared/types";
import { type CheckRun } from "../../shared/board";
import { type RealignOutcome, type TaskAutoMerge } from "../services/task-automerge";
import type { LandingState } from "../services/landing-audit";
import type { RepoProbe } from "../services/deliveryReportChecks";
import { type LandingQueue } from "../services/landing-queue";
import { type BranchStatus } from "../services/worktree-gc";
import { type ReviewCheck } from "../services/review-checks";
import type { LifecycleHookRunner } from "../services/lifecycle-hooks";
import { type MemoryFloor } from "../services/review-checks-brakes";
import { type CloseCiDraftInput, type DraftCleanup } from "../services/ci-evidence";
import type { ScheduledCardsService } from "../schedule/cards-service";
import type { IntegrationMeasure } from "../services/integration-queue";
import { type MeasureBeforeReviewOpts, type NodeDeliveryCheckout } from "../services/node-delivery-meter";
import { type TaskFile } from "../../shared/task-labels";
import type { ScheduledReviewDeps } from "../services/scheduled-review";
import type { StopCause } from "../lib/abort-cause";

export interface TasksRouterOpts {
  scheduledCards?: ScheduledCardsService;
  /** Current coding-provider catalogs, used to refuse a stale or unknown card model (MP-TASK-03). */
  taskModelSnapshot?: () => ProvidersSnapshot | null;
  /**
   * The repository a delivery report is verified against, and how a root
   * becomes a probe (tests pass a fake). Handed to the router's OWN task
   * service: the agent's `update_task(status="review")` lands on
   * PATCH /api/sessions/:key/tasks/:id, i.e. on THIS service, not on the
   * dispatcher's. Wired only there, the fix verified nothing (2026-09-04).
   */
  repoRootFor?: (args: { taskId: string; projectId: string | undefined; assignedTopicId: string | null }) => string | null;
  /** Complete repository roots known to the host, including non-selectable projects. */
  listRepoRoots?: () => string[];
  probeFor?: (root: string) => RepoProbe;
  /**
   * The landing queue, owned by the host so a planned restart can see the
   * lands still queued or running: on 2026-09-04 a restart cut a land in
   * half (the merge done, the card bounced back to in_progress and its
   * delivery branch forgotten) because quiescence counted turns only.
   */
  landings?: LandingQueue;
  /** All project dirs the server knows (same union the dispatcher resolves against). */
  listProjectDirs?: () => string[];
  /** Workspace root for scaffolding a NEW project from the board. */
  workspaceDir?: string;
  /** Abort a running headless turn (human "stop" on a dispatched task). */
  abortTurn?: (sessionKey: string, cause: StopCause) => Promise<void>;
  /** Stop command process groups owned by a card after it is done or archived. */
  stopCardProcesses?: (cardId: string) => void | Promise<void>;
  /** Stop process groups owned by a fan-out topic when its losing attempt is archived. */
  stopTopicProcesses?: (topicId: string) => void | Promise<void>;
  /** Stop what that chat's commands left running. Default: `stopChatProcesses`. */
  stopSessionProcesses?: (sessionKey: string) => void | Promise<void>;
  /** End the turn parked on a question in a losing attempt's chat (`lib/close-asked-turn.ts`, ASK-15). */
  closeAskedTurn?: (sessionKey: string, reason: string) => void;
  /** Closes the headless page of a browser window that dies with its chat. */
  destroyBrowserContext?: (contextId: string) => Promise<void> | void;
  /** Is this session's turn running right now (open stream)? Absent means unknown, hence no. */
  hasLiveTurn?: (sessionKey: string) => boolean;
  /**
   * Kill the WHOLE process tree an agent's Bash tool spawned for this session
   * — not just the CLI turn. `abortTurn` cuts the turn (SIGINT to the CLI,
   * recorded as cancelled); it never touches a child that Bash left running
   * (a test suite, a dev server). Without this, "Ferma" stops the agent and
   * lets the heavy work it launched keep running — exactly the load a stop is
   * meant to escape. Called BEFORE `abortTurn` so the process table is read
   * while the tree is still intact (a CLI that exits first reparents its
   * children to init, and a snapshot taken after that no longer sees them).
   */
  killAgentTree?: (sessionKey: string) => Promise<void>;
  /**
   * Auto-merge a task's worktree branch into main on approve (opt-in per board via
   * `dispatchAutoMerge`). Absent ⇒ approve never touches git.
   */
  autoMerge?: TaskAutoMerge;
  /**
   * Real uncommitted changes in the task's branch worktree (junk excluded), or
   * null when the task has no branch worktree. Powers the structural review
   * gate: an agent delivery with uncommitted work is refused with coaching.
   */
  taskWorktreeDirt?: (taskId: string) => Promise<string[] | null>;
  /**
   * Come `taskWorktreeDirt`, ma dice anche SE ha potuto leggere.
   * `ok: false` = `git status` non ha risposto: trattare come sporco.
   * Chi distrugge usa questa; chi solo consiglia usa `taskWorktreeDirt`.
   */
  taskWorktreeDirtProbe?: (taskId: string) => Promise<{ ok: boolean; paths: string[] } | null>;
  /** The refusal text when the card's worktree visited another local branch holding commits outside the delivered one; null = nothing to say. */
  taskStrayBranches?: (taskId: string) => Promise<string | null>;
  /** The refusal text when no commit of the card's branch declares a resolvable `Req:`/`Change:` (spec-flow D24); null = nothing to say. */
  taskWorkRef?: (taskId: string) => Promise<string | null>;
  /** Publishes the card's branch to origin under its own name; a string = the refusal text. */
  taskPublishBranch?: (taskId: string) => Promise<string | null>;
  /** Ceiling (ms) for the delivery steps with no poll leg: the user hook and the worktree probe. */
  stepTimeoutMs?: number;
  /**
   * Il task ha (o ha avuto) un tentativo con worktree di ramo registrato?
   *
   * Serve al cancello `review_needs_commit` per distinguere «non ho trovato
   * il worktree» da «questo task non ha mai avuto un ramo» quando la sonda
   * torna `null`. Senza questa distinzione, un task rilasciato dal dispatcher
   * (che azzera `assigned_topic_id`) passava il cancello in silenzio anche
   * con 279 righe non committate — incidente 18/08, card `171b787d`.
   */
  taskHasBranchAttempt?: (taskId: string) => boolean;
  /**
   * Is the card's delivery already on main (its commit, or its branch tip, is an
   * ancestor of main) AND is every worktree still on that branch confirmed clean
   * (or gone)? Only then, with the card's own worktree unreachable, does the review
   * gate accept instead of answering `cannot verify the worktree state`. Unknown
   * (git cannot answer, a probe cannot read) must come back false.
   */
  taskReleasedDeliverySafe?: (taskId: string, projectId: string) => Promise<boolean>;
  /**
   * Il progetto di questa board può davvero avere un worktree isolato?
   *
   * È una condizione del BOARD, non del task, ma si scopriva una volta PER
   * TASK: con «worktree isolato» acceso su un progetto che non è un repo git,
   * ogni dispatch moriva con «worktree richiesto ma il progetto non è un repo
   * git registrato». Il messaggio era corretto e arrivava nel posto sbagliato —
   * a chi guarda un task, invece che a chi ha acceso l'impostazione.
   *
   * Esposto insieme alle impostazioni così il pannello può dirlo PRIMA.
   *
   * `true` = ready. `"no-git"` / `"nested-worktree"` name the exact cause
   * (the same classification as `classifyWorktreeSource`), so the panel shows
   * the right warning instead of a generic one.
   */
  worktreeReady?: (projectId: string) => true | "no-git" | "nested-worktree";
  /**
   * The task branch's state relative to main, read from the PROJECT repo by
   * CONTENT (so a squash-land still reads "merged"). `null` ⇒ the task has no
   * branch worktree. Gates the post-land reap: a branch whose content isn't on
   * main is never destroyed, whatever the merge step claimed.
   */
  taskBranchStatus?: (taskId: string) => Promise<BranchStatus | null>;
  /** The files that differ from the card's merged pull request, after `taskBranchStatus` said `unmerged`. */
  taskMergedPrNote?: (taskId: string) => string | null;
  /**
   * The task branch and the most recent commit that is the task's OWN, for the
   * delivery snapshot taken when a task enters `review`. Not the branch tip: a
   * branch born from the shared checkout's HEAD carries commits inherited from
   * whoever was working there, and pointing the audit at one of those makes the
   * card claim someone else's work (10/08: `dd2aa40d` → `987cd8ae`).
   *
   * `null` ⇒ niente da fotografare (task in-place senza branch, o la domanda non
   * ha avuto risposta: si lascia stare quel che c'è). `commit: null` ⇒ verificato,
   * la card non ha prodotto codice — che è un'informazione, e va registrata.
   */
  /**
   * The CI phase (`services/integration-queue.ts`): the repository a card's
   * branch lives in, for the integration commit. Absent = no CI phase, lands go
   * straight to the land queue as before.
   */
  integrationRepo?: (taskId: string) => Promise<string | null>;
  /** Moves the card's live local worktree to a branch of this name; false = it has none. */
  switchTaskBranch?: (taskId: string, branch: string) => Promise<boolean>;
  /** Test seam: the GitHub doors the conflict step uses on a redelivery; the real `gh` by default. */
  conflictGithub?: () => import("../services/ci-evidence").GithubPort;
  /** Test seam: the merge queue state behind a card (default: asked to GitHub through the repo's origin). */
  mergeQueueMode?: (taskId: string) => Promise<"on" | "off" | "unknown">;
  /** How often a CI still running is read again at the door of review (default one minute). */
  entryCiPollMs?: number;
  /** The git and gh reads of the CI gates before a review; absent = the real ones. */
  reviewCiRun?: (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;
  /** Reads the checks the PR of a branch shows now; the real `gh` read by default. Tests inject it. */
  readPrChecksNow?: (cwd: string, branch: string) => Promise<import("../services/pr-checks-reread").PrChecksNow>;
  /** Replaces the scheduled review's own doors (checkout and tests, the reviewer model, git proofs); absent = the real ones. */
  scheduledReviewDoors?: Partial<Pick<ScheduledReviewDeps, "inspect" | "sense" | "falseMainClaims" | "onMain" | "outsideMain" | "diffChunks">> & {
    /** The read of the PR body and the model call inside the real `sense` door. */
    prBody?: (repoPath: string, branch: string) => Promise<string | null>;
    runSense?: (prompt: string, model: string, cwd: string, nonce: string) => Promise<import("../services/scheduled-review").SenseVerdict>;
  };
  /**
   * main's own CI for a project (`services/main-ci-watch.ts`): the commits of its main, the push CI of
   * each, and whether a commit came in with a sha. `null` = the project has no repository here. Absent = the
   * board does not watch main.
   */
  mainCiPort?: (projectId: string) => Promise<import("../services/main-ci-watch").MainCiPort | null>;
  /** Tests: replaces the GitHub calls the zero-job rerun (`services/ci-zero-job-rerun.ts`) makes for the sweep. */
  zeroJobRerunPort?: import("../services/ci-zero-job-rerun").ZeroJobRerunPort;
  /** Tests: replaces the `owner/name` lookup (`gh`) the zero-job rerun's ask does on a card's checkout. */
  zeroJobRerunRepoName?: (repoPath: string) => Promise<string | null>;
  /** Tests: replaces the git + CI measure of an integration batch. */
  integrationMeasure?: (projectId: string, taskIds: string[]) => Promise<IntegrationMeasure>;
  /** Tests: how long an idle integration queue collects cards before measuring. */
  integrationCollectMs?: number;
  /** How long a land may wait on a bar with no verdict before a person is asked. Default 3 hours; tests shorten it. */
  landWaitCapMs?: number;
  /** Tests: the files between two commits of a card (git diff --name-only). */
  integrationFilesBetween?: (taskId: string, from: string, to: string) => Promise<string[] | null>;
  /** Tests: replaces the git probe the approve asks whether a card's delivery exists (`approve-delivery-guard.ts`). */
  deliveryProbe?: import("../services/approve-delivery-guard").DeliveryProbe;
  /** A commit of the delivered branch that is not on main (null = none, undefined = cannot tell): a proof on main does not close over it. */
  branchOutsideMain?: (repoPath: string, branch: string, commit: string) => Promise<string | null | undefined>;
  /** Tests: replaces the `gh` calls the approval makes to read the merge queue (`approval-merge-group.ts`). */
  approvalCiPorts?: import("../services/approval-merge-group").ApprovalCiPorts;
  /** Tests: replaces the probe that looks for a card's earlier code not on main (earlier branch, `prior_commit`, PR). */
  priorWorkProbe?: import("../services/approve-delivery-guard").PriorWorkProbe;
  taskDeliveryRef?: (taskId: string) => Promise<{
    branch: string; commit: string | null;
    /** L'entità del lavoro consegnato, quando git ha saputo dirla. */
    filesChanged?: number; insertions?: number; deletions?: number;
  } | null>;
  /**
   * Dove girano i checks pre-review: la cartella del worktree del task e il commit
   * su cui sta in quel momento. `null` ⇒ nessun worktree di branch (task in-place),
   * niente su cui eseguire → gate saltato. Il commit serve a datare l'esito: un
   * "verde" vale per QUEL codice, non per il branch a vita.
   */
  taskCheckoutRef?: (taskId: string) => Promise<{ cwd: string; commit: string | null } | null>;
  /**
   * The user's `task-deliver` hook (HOOKS-02): the first and cheapest gate on
   * the move to `review`, asked before the dirt probe and the checks.
   */
  hooks?: LifecycleHookRunner;
  /**
   * Brings main into the card's branch BEFORE the pre-review checks run, the
   * way the land does before merging (`taskAutoMerge.realign`). `ok:false` is
   * the verdict itself: the checks do not start.
   */
  realignForChecks?: (taskId: string) => Promise<RealignOutcome>;
  /**
   * AUTOMATIC LAND (`services/auto-land.ts`). What the merge of `commit` (the
   * exact delivered commit, net of main) changes, to know whether a person must
   * look and whether the merge reloads the live server (`null` = unknown, and
   * the land does not happen); the turns open on this server right now; the poll
   * beat of the wait for zero turns.
   */
  deliveryFiles?: (taskId: string, commit: string) => Promise<string[] | null>;
  /** Which of those files the bar's configuration names; `null` = unknown. */
  deliveryReferenced?: (taskId: string, commit: string, files: string[]) => Promise<string[] | null>;
  /** `insideLand`: asked from within a land, which does not count itself. */
  liveTurnCount?: (opts?: { insideLand?: boolean }) => number | Promise<number>;
  autoLandPollMs?: number;
  /** How often a CI still running on a node delivery's commit is read again before review. Absent = three minutes. */
  nodeCiPollMs?: number;
  /** The publish check of a node delivery's branch, run before its CI is read. Returns the refusal, or null. */
  publishNodeBranch?: (taskId: string) => Promise<string | null>;
  /**
   * A delivery planted from another machine has a branch and no worktree: a
   * throwaway checkout of it, so the board's bar can be measured on the commit
   * that will land. `null` = cannot make one (the card stays unmeasured).
   */
  nodeDeliveryCheckout?: (taskId: string) => Promise<NodeDeliveryCheckout | null>;
  /** Files of the branch's own commits, for the labels of a card with no worktree. */
  ownBranchFiles?: (repoPath: string, branch: string) => Promise<TaskFile[] | null>;
  /** Replaces the git-backed reader of own-commit files (tests). */
  ownCommitFiles?: (cwd: string) => Promise<TaskFile[] | null>;
  /** The non-merge commits (with their files) made after `since`, or null when git cannot say. Real git by default. */
  commitsSince?: (cwd: string, since: string) => Promise<{ sha: string; files: string[] }[] | null>;
  /**
   * Called once when the router exists, with the two doors the node lane and the
   * boot sweep need and cannot reach any other way.
   */
  onAutoLand?: (api: {
    /** Measure a node delivery's bar, then land it by itself if the verdict allows. */
    measureNodeDelivery: (taskId: string) => Promise<void>;
    /** The bar measured while the card is still with its agent: the red to hand back, or null. */
    measureNodeDeliveryBeforeReview: (taskId: string, opts?: MeasureBeforeReviewOpts) => Promise<string | null | undefined>;
    /** Re-run the verdict over every review card: lost timers do not strand a card. */
    sweepAutoLand: () => Promise<number>;
    /** Ask for a card's land again, through the door of whoever decided it (automatic land or CI phase). */
    relaunchLand: (projectId: string, taskId: string) => Promise<void>;
    autoLandIsWaiting: (taskId: string) => boolean;
    /** The reconciler's reviewer rejected a delivery: it goes back to its author. */
    reviewBounce: (projectId: string, taskId: string, why: string) => boolean;
    /** The reconciler's reviewer cleared a delivery: offer it to the automatic land's verdict. */
    tryAutoLand: (projectId: string, taskId: string) => Promise<unknown>;
    /** The conflict step on one card in review; true = it was cured or sent back. */
    returnConflict: (projectId: string, taskId: string) => Promise<boolean>;
    /** A bar that just turned green: start the scheduled review pass now instead of at the next sweep. */
    startScheduledPassOnGreen: (task: import("../services/task-shapes").Task) => void;
  }) => void;
  /**
   * Il provider con cui ricavare un titolo leggibile da una card dettata.
   *
   * Assente ⇒ nessun titolo generato, resta quello del composer: è una
   * comodità, e una board senza modello configurato deve continuare a
   * funzionare come prima.
   */
  namingProvider?: () => AIProvider | null;
  /**
   * Timbra l'esito di atterraggio di UNA card, subito dopo un land.
   *
   * Due modi, e la differenza è il punto: uno stato concreto è ciò che il land
   * HA VISTO (merge uscito zero, o fallito) e vale come fatto — si registra
   * mentre il ramo esiste ancora e la passata periodica non lo tocca più.
   * `"ask"` è il caso in cui il land non sa (nessun ramo, o niente da portare):
   * lì si chiede al repo, ed è una deduzione come le altre.
   *
   * Best-effort: se non risponde, la passata periodica raggiunge comunque le
   * card senza testimonianza.
   */
  stampLanding?: (taskId: string, verdict: LandingState | "ask") => Promise<void>;
  /**
   * Segna la card come «land richiesto, non ancora atterrata» — nel momento in
   * cui il land si ACCODA, prima che git abbia fatto qualunque cosa.
   *
   * Serve perché il `done` arriva SUBITO (la rotta approva e risponde) mentre la
   * fusione arriva dopo: fra i due c'è una finestra in cui la card è chiusa e
   * nessuno può dire se il codice è su main. Se in quella finestra il processo
   * muore — o il land non parte affatto — senza questo timbro la card resta in
   * Done senza verdetto, cioè indistinguibile da una atterrata. È esattamente lo
   * stato che ci è costato le 16 card dell'11/08.
   *
   * Il timbro è `unlanded` NON testimoniato: dice il vero (non è su main in
   * questo istante) e lascia alla passata periodica il diritto di correggerlo se
   * il land è morto a metà dopo aver mergiato davvero.
   */
  markLandPending?: (taskId: string) => void;
  /**
   * LA PROVA CHE IL LAND È AVVENUTO, chiesta al repo e non al resoconto del
   * merge: il commit di fusione è dentro l'integrazione (`main`) di QUEL
   * checkout?
   *
   * `git merge --no-ff` uscito zero dice che una fusione è riuscita, non su
   * quale ramo: il land può atterrare su un checkout parcheggiato altrove, o su
   * un worktree usa-e-getta che poi non si è ricucito. Il 13/08 tre card sono
   * passate a `done` col ramo mai arrivato su main, e `landing_state` diceva
   * `landed` — cioè il campo raccontava un resoconto, non un fatto.
   *
   * `true` = il commit è antenato dell'integrazione · `false` = provatamente no
   * (e allora la card NON si chiude e il worktree NON si pota) · `null` = git
   * non ha risposto, quindi non lo si sa e non si scrive `landed`.
   *
   * Assente ⇒ nessuna prova disponibile su questo host, che vale `null`: si
   * chiude la card (il merge è uscito zero) ma il verdetto resta
   * `unverifiable`. Un verdetto `landed` lo scrive SOLO questa prova.
   */
  confirmLandedOnMain?: (repoPath: string, commit: string) => Promise<boolean | null>;
  /**
   * Asked BEFORE the merge, on a card whose delivery no bar ever measured: is
   * the delivery commit already on the published main anyway, or inside the
   * merge this card's own land already wrote there (another session's land,
   * a PR merged by hand, a GC's `merge task <id>`)? A SHA = the proof, and the
   * card lands and closes without ever asking for the measure; `null` = no
   * such proof, and the unmeasured-delivery gate stands as before.
   *
   * Absent ⇒ no such question, and an unmeasured delivery always stops there.
   */
  alreadyLandedProof?: (repoPath: string, taskId: string, commit: string) => Promise<string | null>;
  /** Whether that work is still all there. Default: asked of git (`work-on-main.ts`). */
  workOnMain?: (repoPath: string, commit: string) => Promise<"there" | "gone" | "unclear">;
  /**
   * Did another pull request bring the whole delivered branch to main under other commits
   * (`services/reconciler-topics-carried.ts`)? Asked only on boards whose reconciler is "on". Absent = no.
   */
  deliveryCarried?: (taskId: string) => Promise<boolean>;
  /**
   * Pushes `main` to origin after a confirmed land, fast-forward only
   * (`main-on-origin.ts`). Absent = no push (tests that do not care).
   * An `ok:false` does NOT undo the land (the work is on the local main): the
   * card gets `unpushed` plus a thread line, and the periodic sweep retries.
   */
  /** Starts the release to production after a confirmed land (`late.releaseToProduction`); fire and forget, it reports in the log. Absent = none. */
  releaseAfterLand?: (repoPath: string, commit: string) => void;
  /**
   * Asks for the release of the live checkout's main (`requestMainRelease`, release mode).
   * `commit` = the landed main commit, `null` = the newest main on origin (a land the merge
   * queue merged). Absent = the real one. Test seam.
   */
  releaseMain?: (repoPath: string, commit: string | null) => Promise<"started" | "already" | "off">;
  pushMainAfterLand?: (repoPath: string) => Promise<{ ok: true; pushed: number } | { ok: false; reason: string }>;
  /**
   * Close the delivery's draft pull request and delete its branch on origin.
   * Absent ⇒ the real `gh`/`git` (`closeCiDraft`); the seam exists so the three
   * doors that call it can be proved without a GitHub account, the same way
   * `deleteTaskWorktree` and `confirmLandedOnMain` are.
   */
  closeDelivery?: (input: CloseCiDraftInput) => Promise<DraftCleanup>;
  /**
   * Delete the task's worktree + branch + store row (the worktree-manager
   * path). Called after a landing: once merged, the worktree has no value and
   * keeping it is how 30+ stale worktrees accumulated.
   */
  deleteTaskWorktree?: (taskId: string) => Promise<boolean>;
  /** Where the folder of a losing attempt goes: the Trash (`folderTrash`). Null or absent: the folder stays, and the card says so. */
  folderTrash?: MoveToTrash | null;
  /**
   * Tear down the task's live preview server (booted at review-time by the
   * preview manager). Called on land, approve→done and archive so a merged/closed
   * task frees its pool port. Idempotent; absent ⇒ no preview to reap.
   */
  teardownPreview?: (taskId: string) => Promise<void>;
  /**
   * Smonta le tab del task ARCHIVIATO: cancella `task-browser-tabs:<id>` e
   * `task-browser-layout:<id>` (root + sottoalbero) e rilascia i contesti
   * browser che ci trova dentro — `services/task-tab-teardown.ts`, dove sta il
   * perché. Restituisce gli id toccati, che finiscono nel `task:deleted` così i
   * client dimenticano le chiavi invece di ri-PUTtarle dal loro debounce.
   * Assente ⇒ passo saltato (test, fixture): il ripasso al boot rimedia.
   */
  teardownTaskBrowserState?: (taskId: string) => { taskIds: string[] };
  /**
   * Boot the review preview from the task's worktree. Serve alla scelta del
   * vincitore di un fan-out: la consegna arriva in review PRIMA che il task abbia
   * un worktree suo (quello del tentativo 1 può non essere il vincitore), quindi
   * l'anteprima non può partire alla consegna — parte quando il worktree del task
   * diventa quello scelto. Assente ⇒ nessuna anteprima, la scelta funziona lo stesso.
   *
   * `explain: true` = l'ha chiesto una persona (POST …/preview su una card già in
   * review): il ramo «non è stato possibile» deve lasciare la sua review-note col
   * motivo invece di tacere.
   */
  preparePreview?: (taskId: string, opts?: { explain?: boolean }) => Promise<void>;
  /**
   * Callback chiamata subito dopo che il `checksGate` interno e' stato creato.
   * Serve a `server.ts` per passare `checksGate.runningCount` al dispatcher:
   * il gate e' una closure della rotta, ma il dispatcher nasce prima della rotta
   * e non puo' riceverlo al costruttore. Con questo hook il wiring e' immediato
   * e senza accoppiamenti circolari.
   */
  /**
   * `hooks.settleDelivery` rides along because it answers the OTHER half of the
   * same question: the periodic sweep that switches off an orphaned `running`
   * light (`services/checks-lights.ts`) has the card ids in hand, and without
   * this the honest light would just park the card - nothing in this process
   * restarts a round whose gate key is gone, and the boot resume now gives up
   * after three rounds (`MAX_DELIVERY_ROUNDS`). It is a no-op for a card this
   * process holds no delivery for.
   * `hooks.isDelivering` tells the dispatcher that a card without a turn is not
   * stuck: its agent was answered and the gates are still working on it.
   */
  onChecksGate?: (
    gate: import("../services/checks-gate").ChecksGate,
    hooks: { settleDelivery: (taskId: string) => void; isDelivering: (taskId: string) => boolean },
  ) => void;
  /**
   * The memory a pre-review command waits for before it starts: a delivery's
   * unit tree is 4-11 GB, and nothing else holds it back once the card was
   * admitted. Passed by `server.ts` with the real probe. Absent = the checks
   * never wait on memory, which is what the route tests need: their result must
   * not depend on how much memory the machine running them has left.
   */
  checksMemoryFloor?: MemoryFloor;
  /**
   * Reads the pull request CI verdicts for the delivered commit (KANBAN-84): one
   * row per declared `github-ci:*` check, from one push and one poll loop, called
   * only after every local command is green and the lane is given back.
   * Absent with a declared CI row = NOT MEASURED, never a pass.
   */
  ciEvidence?: (input: {
    cwd: string; sha: string; taskId: string; checks: ReviewCheck[];
    /** The links of the wait, as soon as they exist: they go on the card. */
    onCiWait?: (links: { prUrl: string; runUrl?: string }) => void;
    /** Aborted when the round is cancelled: the wait on GitHub ends with it. */
    signal?: AbortSignal;
  }) => Promise<CheckRun[]>;
  /**
   * Closes the card's open pull requests on a branch other than the one this
   * round's checkout is on (`supersedeEarlierRounds` in ci-supersede.ts),
   * called once at the start of every round that declares CI rows.
   * Housekeeping: never awaited by the round, never allowed to throw into it.
   */
  supersedeEarlierRounds?: (input: { cwd: string; taskId: string }) => Promise<unknown>;
  /**
   * A paid model's reading of the diff of a delivery written by a free model
   * (server/services/free-gate.ts). Absent = no free-model gate, which is what
   * the route tests that do not exercise it need.
   */
  freeGateVerifier?: import("../services/free-gate").FreeGateVerifier;
  /**
   * GitHub's `mergeable` for the open pull request whose head is `branch`
   * (`CONFLICTING`, `MERGEABLE`, `UNKNOWN`), or null when there is none or the
   * read failed. Read by the review sweep for green cards waiting on a person.
   */
  reviewPrMergeable?: (taskId: string, branch: string) => Promise<string | null>;
  /** The waits for a mail (`mail/waits`), read when a tool declares or withdraws one; absent until the boot has built them. */
  prWaits?: () => import("../pr-waits/service").PrWaits | null;
  localWaits?: () => import("../local-waits/service").LocalWaits | null;
  mailWaits?: () => import("../mail/waits/service").MailWaits | null;
}

