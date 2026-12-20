/**
 * The human board API: `/api/boards/:projectId/...`, project-scoped, actor
 * "user". Moved out of `createTasksRouter` (server/routes/tasks.ts) as one
 * block, unchanged: the router still decides `isBoard` and hands the request
 * here, and every closure value the block used arrives through
 * `BoardRouteDeps` under the same name.
 */
import { boardListBody, parseDoneLimit } from "./board-list";
import { askClassRefusal, parseAskClass, restartAskRefusal } from "../../shared/ask-class";
import { resolveReservedAskClasses } from "../services/app-settings";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../types";
import { canonicalBoardIdForPath } from "../lib/board-alias";
import { titoloMigliore } from "../services/task-title";
import { isLandedWork, NOTE_ARCHIVED_BY_HUMAN, NOTE_STOPPED_BY_HUMAN, NOTE_UNQUEUED_BY_HUMAN, PARKED_STOPPED, pressedADeadQuickReply, type TaskStatus } from "../../shared/board";
import { findDuplicateGroups } from "../../shared/task-similarity";
import { landedOnMain } from "./tasks-ci-phase";
import { parseTaskPatch, unapplicableFieldsBody, type FieldRead } from "./task-patch";
import { answerRoutedAsk, pendingRoutedAsk, routedAskIsConfirmation, DEAD_QUESTION_LINE, type AskRoutingDeps } from "../services/board-ask-routing";
import { PERSON } from "../services/turn-gate";
import { answerPendingMailFromThread } from "../lib/outbound-mail-ledger";
import { isConfirmReply } from "../lib/outbound-gate";
import { isLandActionLabel, isPublishActionLabel, projectIdForPath, TaskServiceError, UNASSIGNED_PROJECT_ID, type Task, type TaskService } from "../services/tasks";
import { interceptBoardAction } from "../services/board-actions";
import { gateThenLoadBeforeLand } from "../services/land-gate";
import { isSightOkYes, sightOkHoldOf, sightDelegationFor } from "../services/visual-ok-gate";
import { listDelegatedSightApprovals } from "../services/sight-ok-delegation";
import { FRESH_SESSION_NOTE } from "../../shared/task-comment-service";
import type { TaskDispatcher } from "../services/task-dispatcher";
import type { LandingQueue, LandingTicket } from "../services/landing-queue";
import { checkDispatchMachine } from "../services/board-dispatch-machine";
import { canonicalProjectIdentity, projectPathOfAnyId } from "../lib/project-identity";
import { approveDeliveryGuard, createGitDeliveryProbe, createGitPriorWorkProbe } from "../services/approve-delivery-guard";
import { ciEvidenceNamesAJob, hasCodeToLand } from "../../shared/board";
import { MAX_CHECKS, STATIC_RAILS_CHECK, parseReviewChecks } from "../services/review-checks";
import { linkNotes, proposeLink, type LinkKind } from "../services/task-intake";
import { isTaskLabel } from "../../shared/task-labels";
import { stopCauseOf, STOP_CAUSE_HEADER, type StopCause } from "../lib/abort-cause";
import { ScheduledCardsError, type ScheduledCardsService } from "../schedule/cards-service";
import { invalidateProbeCache } from "../services/url-probe-cache";
import { staleTaskModelError, isStaleModelChange, taskModelIsCurrent } from "../services/task-model-catalog";
import { decodeMemoryQueueRef } from "../services/dispatch-memory-reference";
import { gateAutomationCard, isAutomationCreator, noteAndWireBlocker } from "../services/card-dedupe";
import { isReminderSyncSource } from "../../shared/agent-card-contract";
import { NODE_RUN_CREATE_REFUSAL, topicIsNodeRun } from "../lib/node-run-create-gate";
import { knownTopicId, resolveCreatedBy, resolveCreatedSource } from "../lib/created-by";
import { PERSON_SIGNER, resolveRequestSigner } from "../lib/request-signer";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { createPersonOkLand } from "../services/person-ok-land";
import { readOwnWorkflowRules, readWorkflowRules, writeWorkflowRules } from "../services/board-workflow";
import { CI_PHASE_MODES, MAX_PERSON_PATHS, STAGE_CI, WORKFLOW_COLUMNS, parseCiPhase, parsePersonPaths, parseReviewerCovers, parseReviewerModels, parseScheduledReviewMinutes, type ReviewerModels } from "../../shared/workflow";
import type { TasksRouterOpts, emitReviewReadyEdge } from "./tasks";
import { parseRequires } from "../services/machine-capabilities";

/**
 * The board's `deployCommand` setting is empty, but the project ALREADY HAS a
 * `deploy` script in its `package.json` — the same shape as `dispatchAutoMerge`
 * suggesting nothing, except here there is something concrete to point at.
 * Returns the command to SUGGEST (never writes it), or `null` when there is no
 * `package.json`, it has no `scripts.deploy`, or it fails to parse.
 *
 * The runner prefix follows `packageManager` (Corepack's field) when present —
 * a `yarn@`/`pnpm@` project suggesting a `npm run` command that happens to work
 * by luck is worse than no suggestion, because it looks authoritative.
 */
function deploySuggestionFromPackageJson(projectPath: string): string | null {
  try {
    const raw = readFileSync(join(projectPath, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown>; packageManager?: string };
    if (typeof pkg?.scripts?.deploy !== "string") return null;
    const pm = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
    const runner = pm === "yarn" ? "yarn" : pm === "pnpm" ? "pnpm run" : pm === "bun" ? "bun run" : "npm run";
    return `${runner} deploy`;
  } catch { return null; }
}

/**
 * `?labels=visibile,bugfix` → la lista, filtrata dal vocabolario chiuso. Ciò che
 * non è un'etichetta nota si scarta in silenzio: un filtro sconosciuto deve
 * restituire "tutto", non un 400 che rompe una board aperta da una versione
 * precedente. Il servizio lo rifiltra comunque (una porta sola non basta se
 * l'altra la si può aprire da fuori).
 */
function parseLabelsParam(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const wanted = raw.split(",").map((s) => s.trim()).filter(isTaskLabel);
  return wanted.length ? wanted : undefined;
}

/**
 * Everything the board routes read from `createTasksRouter`'s closure, passed
 * explicitly. Same objects, same functions: the router builds this once.
 */
export interface BoardRouteDeps {
  ctx: AppContext;
  dispatcher: TaskDispatcher | undefined;
  opts: TasksRouterOpts | undefined;
  matchRoute: AppContext["matchRoute"];
  json: AppContext["json"];
  readJSON: AppContext["readJSON"];
  broadcastToAll: AppContext["broadcastToAll"];
  svc: TaskService;
  scheduledCards?: ScheduledCardsService;
  askRouting: AskRoutingDeps;
  landings: LandingQueue;
  emitReviewReadyEdge: typeof emitReviewReadyEdge;
  titoloInSottofondo: (task: { id: string; text: string; description: string | null }, projectId: string) => void;
  resolveBoardId: (projectId: string, text: unknown, description: unknown, byTitle?: boolean) => string;
  sweepRemoteDelivery: (
    projectId: string, taskId: string, reason: string,
    over?: { cwd?: string | null; landed?: string | null; extra?: Array<string | null | undefined> },
  ) => Promise<void>;
  captureDelivery: <T extends { id: string; status: string }>(task: T, prevStatus?: string) => Promise<T>;
  /** Backfills a review card's own commit when its branch outran the last capture. */
  capturaConsegna: (taskId: string) => Promise<boolean>;
  triggerUrlProbe: (taskId: string, outputUrl: string | null, projectId?: string) => void;
  cutLiveTurn: (t: { id: string; assignedTopicId: string | null; dispatchState: string | null }, reason: string, cause: StopCause) => boolean;
  enqueueLand: (projectId: string, taskId: string, landOpts?: { force?: boolean; signer?: string }) => LandingTicket;
  enqueueLandOnDone: (projectId: string, taskId: string, branch: string) => LandingTicket | null;
  /** A silent CI keeps a dragged-to-Done card in review with the decision to land kept: `true` = held. */
  holdDoneForSilentCi: (projectId: string, taskId: string) => boolean;
  /** The CI phase (`integration-queue.ts`): `true` = the card entered it, `false` = this board has none. */
  enterCiPhase: (projectId: string, taskId: string) => boolean;
  /** The land queue's own door, behind the CI phase: for "Landa e pubblica", which goes online now. */
  landDirect: (projectId: string, taskId: string, landOpts?: { force?: boolean; signer?: string }) => LandingTicket;
  proposeDeployIfConfigured: (projectId: string, taskId: string) => void;
  runDeploy: (projectId: string, taskId: string, command: string) => Promise<void>;
  publishProject: (projectId: string) => Promise<{ ok: boolean; branch?: string; output?: string; error?: string; code?: string }>;
  filterMedia: (raw: unknown) => string[] | undefined;
  acceptPreview: (raw: unknown) => FieldRead;
  rejectDeliveryPatch: (body: unknown) => Response | null;
  asTaskStatus: (raw: string | null | undefined) => TaskStatus | undefined;
  fail: (e: unknown) => Response;
  checksRedGate: (projectId: string, taskId: string, force: unknown) => Response | null | Promise<Response | null>;
  /** The board a chat works on, for the cards its questions may approve (card be52a064). */
  boardOfSession?: (sessionKey: string) => string | null;
}

export function createBoardRoutes(deps: BoardRouteDeps) {
  const {
    ctx,
    dispatcher,
    opts,
    matchRoute,
    json,
    readJSON,
    broadcastToAll,
    svc,
    scheduledCards,
    askRouting,
    landings,
    emitReviewReadyEdge,
    titoloInSottofondo,
    resolveBoardId,
    sweepRemoteDelivery,
    captureDelivery,
    capturaConsegna,
    triggerUrlProbe,
    cutLiveTurn,
    enqueueLand,
    enqueueLandOnDone,
    enterCiPhase,
    landDirect,
    proposeDeployIfConfigured,
    runDeploy,
    publishProject,
    filterMedia,
    acceptPreview,
    rejectDeliveryPatch,
    asTaskStatus,
    fail,
    checksRedGate,
    boardOfSession,
  } = deps;
  const repoPathOfProject = (projectId: string) => projectPathOfAnyId(ctx.db, (id) => ctx.projectStore?.get(id)?.path, projectId);
  const deliveryProbe = opts?.deliveryProbe ?? createGitDeliveryProbe(repoPathOfProject);
  const priorWorkProbe = opts?.priorWorkProbe ?? createGitPriorWorkProbe(repoPathOfProject);

  const requestCardProcessStop = (cardId: string): void => {
    try {
      void Promise.resolve(opts?.stopCardProcesses?.(cardId)).catch((error) => {
        console.warn(`[processes] stop after card closure failed for ${cardId}:`, error);
      });
    } catch (error) {
      console.warn(`[processes] stop after card closure failed for ${cardId}:`, error);
    }
  };

  const cardTreeIds = (rootId: string): string[] => {
    const ids: string[] = [];
    const pending = [rootId];
    const seen = new Set<string>();
    while (pending.length) {
      const taskId = pending.pop()!;
      if (seen.has(taskId)) continue;
      seen.add(taskId);
      ids.push(taskId);
      for (const child of svc.get(taskId)?.children ?? []) pending.push(child.id);
    }
    return ids;
  };

  // A card another machine's row owns AND that row answers at an address —
  // the same two conditions `isRemoteTask` applies (task-dispatcher.ts).
  // A row with no `base_url` is a STALE LOCAL row of THIS Mac (one per
  // hostname, agent-census.ts), not a node: treating it as one sent the
  // card to `todo` with FRESH_SESSION_NOTE while `launchOnNode` later
  // bounced it back with "no known address" — the route had already
  // answered `queued`. That case is already covered by `!assignedTopicId`
  // below, so it does not need `isNodeCard` to lie about it.
  const isNodeCard = (card: { machineId?: string | null }): boolean => {
    if (!card.machineId) return false;
    try {
      const localId = ctx.machineStore?.upsertLocal().id ?? null;
      if (localId === null || card.machineId === localId) return false;
      return !!ctx.machineStore?.get(card.machineId)?.baseUrl;
    } catch { return false; }
  };

  const { landAfterPersonOk, approveCardAsPerson, approvableCards } = createPersonOkLand({ svc, checksRedGate, json, enqueueLand, broadcastToAll, boardOfSession });
  // A person's answer in a chat that names this card (lib/chat-card-approval.ts), and the panel's
  // look at the same cards before the click.
  ctx.approveCardAsPerson = approveCardAsPerson;
  ctx.approvableCards = approvableCards;

  return async function boardRoutes(req: Request, pathname: string, method: string): Promise<Response | null> {
    // A recurrence body as sent: wrong types become empty values and the service refuses them.
    const scheduledBody = async () => {
      const body = (await readJSON(req)) as Record<string, unknown> | null;
      const text = (k: string) => (typeof body?.[k] === "string" ? (body[k] as string) : "");
      return {
        text: text("text"), status: text("status"), labels: body?.labels, cron: text("cron"),
        timeZone: typeof body?.timeZone === "string" ? body.timeZone : undefined,
        enabled: typeof body?.enabled === "boolean" ? body.enabled : undefined,
        onlyEnabled: !!body && Object.keys(body).length === 1 && typeof body.enabled === "boolean",
      };
    };
    const scheduledPath = matchRoute(pathname, "/api/boards/:projectId/scheduled-cards");
    if (scheduledPath && scheduledCards) {
      const projectId = scheduledPath.projectId;
      if (method === "GET") return json({ schedules: scheduledCards.list(projectId) });
      if (method === "POST") {
        try {
          const { text, status, labels, cron, timeZone } = await scheduledBody();
          const enabled = (await isVerifiedPerson(req, ctx.db)) ? undefined : false; // born off unless the person made it
          return json(scheduledCards.create({ projectId, text, status, labels, cron, timeZone, enabled }), 201);
        } catch (error) { return error instanceof ScheduledCardsError ? json({ error: error.message }, error.status) : fail(error); }
      }
    }
    const scheduledItem = matchRoute(pathname, "/api/boards/:projectId/scheduled-cards/:scheduleId");
    if (scheduledItem && scheduledCards) {
      const { projectId, scheduleId } = scheduledItem;
      try {
        if (method === "PATCH") {
          const { onlyEnabled, enabled, text, status, labels, cron, timeZone } = await scheduledBody();
          if (enabled === true && !(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("switching a scheduled card on"), 403);
          if (onlyEnabled) return json(scheduledCards.setEnabled(scheduleId, projectId, enabled === true));
          return json(scheduledCards.update(scheduleId, projectId, { text, status, labels, cron, timeZone, enabled }));
        }
        if (method === "DELETE") { scheduledCards.remove(scheduleId, projectId); return json({ ok: true }); }
      } catch (error) { return error instanceof ScheduledCardsError ? json({ error: error.message }, error.status) : fail(error); }
    }
    // Presentation metadata only. A caller cannot claim MCP/system through
    // this header, and it never participates in the human permission gates.
    const actionOrigin = req.headers.get("X-Topics-Action-Origin") === "interface" ? "interface" : "api";
    // Who signs every write on this route; `actor: "human"` stays the permission axis.
    const signer = resolveRequestSigner(req, ctx.db).author;

    /**
     * The REQUEUE half of an unbound reject: no live session to resume, so
     * back to `todo` with the same FRESH_SESSION_NOTE the explicit
     * `board_review reject` writes. Shared by that route (reject with no
     * `assignedTopicId`) and by the comment route's reject+requeue on a card
     * in review with nobody to resume — one function, so the two never drift
     * into reading differently in the thread.
     */
    const requeueUnboundReject = (taskId: string, projectId: string): { task: Task; queued: boolean } => {
      const backInQueue = svc.update({
        taskId, actor: "human", by: signer, projectId,
        patch: { status: "todo" }, origin: actionOrigin,
      });
      try {
        svc.addComment({ taskId, author: "system", kind: "service", content: FRESH_SESSION_NOTE });
      } catch { /* the requeue is what matters */ }
      broadcastToAll({ type: "task:updated", projectId, task: backInQueue });
      const queued = backInQueue.status === "todo";
      if (queued && dispatcher) dispatcher.onEnterTodo(projectId, taskId);
      return { task: backInQueue, queued };
    };

    /**
     * Stacca l'agente vivo da un task e taglia il suo turno.
     *
     * L'ordine conta, ed è quello dello "stop" umano: si PARCHEGGIA prima
     * (release, che azzera il legame col topic) e si taglia dopo — così
     * quando l'`onTurnEnd` del turno abortito arriva trova il task già
     * spostato e lascia cadere la chip, invece di rimetterlo in coda per un
     * tentativo nuovo.
     *
     * Vive qui, in una funzione sola, perché ha DUE chiamanti che devono
     * comportarsi identici: il bottone "Ferma" e l'archiviazione. Prima
     * l'archiviazione non lo faceva affatto — la riga spariva dalla board e
     * l'agente continuava a girare fino al timeout, invisibile: `list()`
     * filtra `archived = 0`, quindi né `reconcile` lo spazzava né il
     * contatore del tetto di concorrenza lo contava (`claim` conta anche lui
     * solo le righe non archiviate). Risultato: token bruciati su un task che
     * non esiste più, e una macchina che crede di avere uno slot libero in
     * più di quanti ne ha davvero.
     *
     * Un FAN-OUT ha N agenti, non uno: `assigned_topic_id` ne punta uno solo
     * (il tentativo 1), quindi tagliare quello lasciava gli altri N-1 a
     * girare, ciascuno nel suo worktree, dopo che l'umano aveva già detto
     * «basta». Si abortiscono tutte le sessioni dei tentativi ancora
     * `running`, e le loro righe si chiudono a `failed`: un tentativo che
     * resta `running` per sempre tiene il task dentro il gate del fan-out
     * (`fanOutGuard`) e fa credere a `reconcile` che ci sia un giro da
     * recuperare.
     *
     * Ritorna il task parcheggiato, o null se non c'era nessun agente da
     * fermare (nel qual caso il chiamante non deve toccare niente).
     */
    const detachLiveAgent = (
      t: { id: string; assignedTopicId: string | null; dispatchState: string | null },
      reason: string,
      cause: StopCause,
    ): Task | null => {
      if (!cutLiveTurn(t, reason, cause)) return null;
      // `stopped` e non NULL: un park senza stato è indistinguibile da un task
      // mai dispacciato, e la card tornava in Backlog senza dire perché.
      return svc.release({ taskId: t.id, requeue: false, by: signer, reason, parkState: PARKED_STOPPED });
    };

    // GET/PATCH /api/boards/:projectId/settings — per-board dispatch config
    // (concurrency cap, effort, worktree, timeout). `autoDispatch` in the
    // patch routes to the GLOBAL switch (see /api/all-boards/settings).
    // Lo STATO della modalità notturna: accesa sì, ma sta dispacciando o
    // aspettando, e per quale motivo. È la differenza fra un interruttore e un
    // pannello di gestione — senza, l'unico modo di sapere perché non parte
    // niente è leggere i log del server. Passa dallo stesso calcolo del gate
    // del dispatcher, così le due cose non possono divergere.
    const bNight = matchRoute(pathname, "/api/boards/:projectId/night-status");
    if (bNight && method === "GET") {
      if (!dispatcher?.nightStatus) return json({ enabled: false, action: "off" });
      try { return json(dispatcher.nightStatus(bNight.projectId)); }
      catch (e) { return fail(e); }
    }

    // THE BOARD'S WORKFLOW (`shared/workflow.ts`): GET gives the columns (the same
    // for every board) and the rules beside them. `/api/boards/*/workflow` is the
    // global default of the rules.
    const bWorkflow = matchRoute(pathname, "/api/boards/:projectId/workflow");
    if (bWorkflow) {
      const scope = bWorkflow.projectId;
      // `rules` = the CI switch and the board's paths a person must look at,
      // resolved; `ownRules` = this scope's row. PUT takes any of
      // `ciPhase` (before | after | off | true | false | null) and `personPaths` (list | null): only the
      // keys present are written, `null` = inherit. A `preset` key from an old
      // caller is accepted and ignored: there is one set of columns now.
      const view = () => ({ columns: WORKFLOW_COLUMNS, rules: readWorkflowRules(ctx.db, scope), ownRules: readOwnWorkflowRules(ctx.db, scope) });
      if (method === "GET") {
        try { return json(view()); }
        catch (e) { return fail(e); }
      }
      if (method === "PUT") {
        const body = ((await readJSON(req)) ?? {}) as { preset?: unknown; ciPhase?: unknown; personPaths?: unknown; scheduledReviewMinutes?: unknown; reviewerModels?: unknown; reviewerCovers?: unknown };
        const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
        if (!has("preset") && !has("ciPhase") && !has("personPaths") && !has("scheduledReviewMinutes") && !has("reviewerModels") && !has("reviewerCovers")) {
          return json({ error: "nothing to write: send ciPhase or personPaths", code: "invalid_input" }, 400);
        }
        if (has("ciPhase") && body.ciPhase !== null && parseCiPhase(body.ciPhase) === null) {
          return json({ error: `ciPhase must be one of ${CI_PHASE_MODES.join(", ")}, true, false or null`, code: "invalid_input" }, 400);
        }
        if (has("scheduledReviewMinutes") && body.scheduledReviewMinutes !== null && parseScheduledReviewMinutes(body.scheduledReviewMinutes) === null) {
          return json({ error: "scheduledReviewMinutes must be 0 (off), a whole number from 10 to 1440, or null", code: "invalid_input" }, 400);
        }
        if (has("reviewerModels") && body.reviewerModels !== null && parseReviewerModels(body.reviewerModels) === null) {
          return json({ error: "reviewerModels must be { primary?, fallback? } with plain model ids, or null", code: "invalid_input" }, 400);
        }
        if (has("reviewerCovers") && body.reviewerCovers !== null && parseReviewerCovers(body.reviewerCovers) === null) {
          return json({ error: "reviewerCovers must be a list of at most 20 short lowercase class names, or null", code: "invalid_input" }, 400);
        }
        const personPaths = has("personPaths") && body.personPaths !== null ? parsePersonPaths(body.personPaths) : null;
        if (has("personPaths") && body.personPaths !== null && personPaths === null) {
          return json({ error: `personPaths must be a list of at most ${MAX_PERSON_PATHS} { pattern, why }`, code: "invalid_input" }, 400);
        }
        try {
          if (has("ciPhase") || has("personPaths") || has("scheduledReviewMinutes") || has("reviewerModels") || has("reviewerCovers")) {
            writeWorkflowRules(ctx.db, scope, {
              ...(has("ciPhase") ? { ciPhase: parseCiPhase(body.ciPhase) } : {}),
              ...(has("personPaths") ? { personPaths } : {}),
              ...(has("scheduledReviewMinutes") ? { scheduledReviewMinutes: body.scheduledReviewMinutes as number | null } : {}),
              ...(has("reviewerModels") ? { reviewerModels: body.reviewerModels as ReviewerModels | null } : {}),
              ...(has("reviewerCovers") ? { reviewerCovers: parseReviewerCovers(body.reviewerCovers) } : {}),
            }, new Date().toISOString());
          }
          return json(view());
        } catch (e) { return fail(e); }
      }
    }

    // Every close given by an independent reviewer, for a person to reread.
    const bDelegated = matchRoute(pathname, "/api/boards/:projectId/delegated-sight-oks");
    if (bDelegated && method === "GET") return json({ items: listDelegatedSightApprovals(ctx.db, bDelegated.projectId) });

    const bSettings = matchRoute(pathname, "/api/boards/:projectId/settings");
    if (bSettings) {
      const projectId = bSettings.projectId;
      if (method === "GET") {
        try {
          const settings = svc.getBoardSettings(projectId);
          // `worktreeReady` NON è un'impostazione: è un fatto sul progetto,
          // che il pannello mostra accanto all'interruttore che ne dipende.
          // `deployCommandSuggestion`: same idea — only when the command is
          // missing AND the project's `package.json` already has a `deploy` script.
          let deployCommandSuggestion: string | null = null;
          if (!settings.deployCommand) {
            let dirs: string[] = [];
            try { dirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort */ }
            const path = dirs.find((d) => projectIdForPath(d) === projectId || canonicalBoardIdForPath(d) === projectId);
            if (path) deployCommandSuggestion = deploySuggestionFromPackageJson(path);
          }
          // `admissionHolds`: same nature as the two above - a fact, not a
          // setting. It says how many times the resource floor held the queue
          // and for how long, so "the board is slow" can be told apart from
          // "the board is stopped" without reading the log by hand. `null`
          // when there is no dispatcher: absent is not zero.
          let admissionHolds: ReturnType<NonNullable<typeof dispatcher>["admissionHolds"]> | null = null;
          try { admissionHolds = dispatcher?.admissionHolds?.() ?? null; } catch { /* best-effort: una misura non blocca le impostazioni */ }
          return json({ ...settings, worktreeReady: opts?.worktreeReady?.(projectId) ?? true, deployCommandSuggestion, admissionHolds });
        } catch (e) { return fail(e); }
      }
      if (method === "PATCH") {
        const body = (await readJSON(req)) as any;
        if (body?.delegateSightOk === true && !(await isVerifiedPerson(req, ctx.db))) {
          return json(personOnlyBody("switching the delegated sight-ok"), 403);
        }
        // Più check del tetto: si dice, non si tronca. Il 12/08 una board ha
        // dichiarato i suoi sei gate, ne sono stati salvati cinque, e il
        // troncato era `test:unit` — l'unico che quella notte trovava i rossi.
        // La board ha continuato a mostrare "verde" su consegne rotte.
        if (Array.isArray(body?.reviewChecks) && body.reviewChecks.length > MAX_CHECKS) {
          return json(
            {
              error:
                `too many checks: you sent ${body.reviewChecks.length}, the maximum is ${MAX_CHECKS}. ` +
                "I do not save a subset of them: you would have a gate you believe you have and do not. " +
                "Drop a few, or join two commands into one with `&&`: the first red stops the chain " +
                "and its exit code arrives whole, the way `" + STATIC_RAILS_CHECK.name + "` does: `" + STATIC_RAILS_CHECK.cmd + "`.",
              code: "review_checks_too_many",
            },
            400,
          );
        }
        // A `github-ci:` row with no job name would read the e2e jobs instead
        // of the job the board meant: refuse it rather than save a wrong gate.
        if (Array.isArray(body?.reviewChecks)) {
          const emptyJob = body.reviewChecks.some((c: unknown) => {
            const cmd = typeof c === "string" ? c : (c as { cmd?: unknown } | null)?.cmd;
            return typeof cmd === "string" && cmd.trim().startsWith("github-ci:")
              && !ciEvidenceNamesAJob({ cmd: cmd.trim() });
          });
          if (emptyJob) {
            return json({ error: "a github-ci check needs a job name: github-ci:<job> or github-ci:<file>.yml/<job>", code: "review_checks_empty_ci_job" }, 400);
          }
        }
        // The default machine is checked BEFORE it is saved: a card born on a
        // board pointing at a machine that cannot run it is parked forever.
        // null or "" clears the rule and needs no check.
        const wantedMachine = body?.dispatchMachineId;
        if (wantedMachine !== undefined && wantedMachine !== null && typeof wantedMachine !== "string") {
          return json({ error: "dispatchMachineId must be a machine id, or null/empty to clear the rule", code: "invalid_machine" }, 400);
        }
        if (typeof wantedMachine === "string" && wantedMachine.trim()) {
          const identity = canonicalProjectIdentity(ctx.db, projectId);
          const check = await checkDispatchMachine({
            machines: ctx.machineStore,
            machineId: wantedMachine.trim(),
            projectPath: ctx.projectStore.get(identity.storeId)?.path ?? null,
          });
          if (!check.ok) return json({ error: check.error, code: check.code }, 400);
        }
        try {
          const settings = svc.updateBoardSettings(projectId, {
            autoDispatch: typeof body?.autoDispatch === "boolean" ? body.autoDispatch : undefined,
            // NIENTE `maxAgents` per board: il tetto è uno solo e si scrive su
            // PATCH /api/all-boards/settings (riga '*'). Qui era accettato,
            // salvato, rimostrato — e non limitava niente.
            dispatchEffort: typeof body?.dispatchEffort === "string" ? body.dispatchEffort : undefined,
            dispatchUseWorktree: typeof body?.dispatchUseWorktree === "boolean" ? body.dispatchUseWorktree : undefined,
            dispatchAutoMerge: typeof body?.dispatchAutoMerge === "boolean" ? body.dispatchAutoMerge : undefined,
            delegateSightOk: typeof body?.delegateSightOk === "boolean" ? body.delegateSightOk : undefined,
            // Empty = off, same reading as `dispatchMcp`/`dispatchModel`: an
            // empty string is an EXPLICIT value ("no command"), not "leave
            // alone" — that one is `undefined`.
            deployCommand: typeof body?.deployCommand === "string" ? body.deployCommand : undefined,
            dispatchTimeoutMin: typeof body?.dispatchTimeoutMin === "number" ? body.dispatchTimeoutMin : undefined,
            dispatchIdleMin: typeof body?.dispatchIdleMin === "number" ? body.dispatchIdleMin : undefined,
            dispatchMcp: typeof body?.dispatchMcp === "string" ? body.dispatchMcp : undefined,
            dispatchModel: typeof body?.dispatchModel === "string" ? body.dispatchModel : undefined,
            // AICTRL-05: nullable, non "auto"-a-stringa come dispatchModel —
            // la chiave assente lascia il valore stare (undefined), la
            // chiave presente ma non booleana torna al default "nessuna
            // scelta" (null), mai a "leave alone".
            dispatchTopicsRouting: body?.dispatchTopicsRouting === undefined
              ? undefined
              : (typeof body.dispatchTopicsRouting === "boolean" ? body.dispatchTopicsRouting : null),
            // Absent leaves the rule alone; null or "" clears it (validated above).
            dispatchMachineId: wantedMachine === undefined ? undefined : (wantedMachine ?? ""),
            // The overflow's switch and the board-wide "this Mac only" mark.
            dispatchOverflow: typeof body?.dispatchOverflow === "boolean" ? body.dispatchOverflow : undefined,
            dispatchStayLocal: typeof body?.dispatchStayLocal === "boolean" ? body.dispatchStayLocal : undefined,
            dispatchPlacement: body?.dispatchPlacement === "mac_first" || body?.dispatchPlacement === "cloud_first" ? body.dispatchPlacement : undefined,
            dispatchFallbackOrder: Array.isArray(body?.dispatchFallbackOrder) ? body.dispatchFallbackOrder.filter((e: unknown) => e === "claude" || e === "codex" || e === "jcode") : undefined,
            dispatchClientBoard: typeof body?.dispatchClientBoard === "boolean" ? body.dispatchClientBoard : undefined,
            backlogTriage: typeof body?.backlogTriage === "boolean" ? body.backlogTriage : undefined,
            dispatchFanOut: typeof body?.dispatchFanOut === "number" ? body.dispatchFanOut : undefined,
            // I QUATTRO CHE LA ROTTA NON INOLTRAVA. Esistono nel servizio, nella
            // tabella e nel tipo, e due di loro li LEGGE il dispatcher a ogni
            // giro — ma qui non passavano, quindi restavano al default per
            // sempre e il PATCH rispondeva 200 con il valore vecchio.
            //
            // `dispatchPaused` ha un interruttore VERO nel pannello
            // (`BoardSettingsPanel.tsx:84-85`, `patch({ dispatchPaused })`):
            // era un interruttore morto, che e' peggio di un interruttore
            // assente perche' promette. Misurato il 18/08: PATCH
            // `{"dispatchPaused":true}` -> risposta 200 con `false`.
            // `dispatchRetryCap` decide quanti turni ha un agente prima che il
            // sistema gli tolga la card: bloccato a 2 e non alzabile da nessuna
            // porta.
            dispatchPaused: typeof body?.dispatchPaused === "boolean" ? body.dispatchPaused : undefined,
            dispatchRetryCap: typeof body?.dispatchRetryCap === "number" ? body.dispatchRetryCap : undefined,
            dispatchRetryBackoffS: typeof body?.dispatchRetryBackoffS === "number" ? body.dispatchRetryBackoffS : undefined,
            language: typeof body?.language === "string" ? body.language : undefined,
            nightMode: typeof body?.nightMode === "boolean" ? body.nightMode : undefined,
            nightModeUntil: typeof body?.nightModeUntil === "string" ? body.nightModeUntil : undefined,
            // Passa dal parser tollerante: il pannello manda una lista di
            // stringhe (una riga = un comando), la board può averne una lunga
            // salvata a mano. Una sola forma canonica esce da qui.
            //
            // Il TRONCAMENTO oltre `MAX_CHECKS` resta giusto in LETTURA (una
            // config vecchia non deve rompere la board) ed è rifiutato in
            // SCRITTURA appena sopra: chi ne manda sette e ne vede salvati
            // cinque crede di avere un cancello che non ha.
            reviewChecks: body?.reviewChecks !== undefined
              ? parseReviewChecks(JSON.stringify(body.reviewChecks))
              : undefined,
          });
          broadcastToAll({ type: "board:settings", projectId, settings });
          // autoDispatch is global — every board header (not just this
          // project's) must flip its pill.
          if (typeof body?.autoDispatch === "boolean") {
            broadcastToAll({ type: "board:dispatch", autoDispatch: settings.autoDispatch });
          }
          return json(settings);
        } catch (e) { return fail(e); }
      }
      return null;
    }

    // POST /api/boards/:projectId/intake/suggest — "dove va questo testo?".
    // Sola LETTURA: guarda la board e restituisce al massimo UNA proposta di
    // collegamento (o niente, che è la risposta giusta quasi sempre). Non
    // tocca un solo task: l'attribuzione la decide l'umano nel composer e
    // viaggia dentro la create. Sta fuori dal prefisso `/tasks` di proposito,
    // così non compete mai con `/tasks/:taskId`.
    const bIntake = matchRoute(pathname, "/api/boards/:projectId/intake/suggest");
    if (bIntake && method === "POST") {
      const body = (await readJSON(req)) as any;
      try {
        const text = typeof body?.text === "string" ? body.text : "";
        const description = typeof body?.description === "string" ? body.description : null;
        if (!text.trim()) return json({ proposal: null });
        const boardId = resolveBoardId(bIntake.projectId, text, description);
        if (boardId === UNASSIGNED_PROJECT_ID) return json({ proposal: null });
        // rootsOnly: un sottotask è la checklist di qualcun altro, non una
        // destinazione — appenderci sotto un feedback lo seppellirebbe.
        // `withDescription`: qui il testo intero è il DATO su cui si decide
        // (proposeLink confronta le descrizioni), non qualcosa da disegnare.
        const candidates = svc.list({ scope: "project", projectId: boardId, rootsOnly: true, withDescription: true });
        const proposal = proposeLink({
          text,
          description,
          candidates: candidates.map((t) => ({
            id: t.id, text: t.text, description: t.description, status: t.status, updatedAt: t.updatedAt,
          })),
          excludeTaskId: typeof body?.excludeTaskId === "string" ? body.excludeTaskId : null,
        });
        return json({ proposal, projectId: boardId });
      } catch (e) { return fail(e); }
    }

    const bCol = matchRoute(pathname, "/api/boards/:projectId/tasks");
    if (bCol) {
      const projectId = bCol.projectId;
      if (method === "GET") {
        const params = new URL(req.url).searchParams;
        const status = params.get("status") || undefined;
        // `?archived=1` = l'archivio di questa board, e SOLO quello: la lista
        // di default resta i vivi. Stessa lettura dei progetti — un filtro,
        // non una colonna in più.
        const archived = params.get("archived") === "1" || params.get("archived") === "true";
        try {
          return json(boardListBody(svc, {
            projectId, status: asTaskStatus(status), labels: parseLabelsParam(params.get("labels")),
            archived, doneLimit: parseDoneLimit(params.get("doneLimit")),
          }));
        }
        catch (e) { return fail(e); }
      }
      if (method === "POST") {
        const body = (await readJSON(req)) as any;
        // A card born in review with a question: the same class gate as the PATCH.
        const bornClassRefusal = askClassRefusal(body?.human_ask ?? body?.humanAsk, body?.human_ask_class ?? body?.humanAskClass, resolveReservedAskClasses());
        if (bornClassRefusal) return json({ error: `human_ask_class: ${bornClassRefusal}`, code: "unapplicable_field", fields: ["human_ask_class"] }, 400);
        const bornRestartRefusal = restartAskRefusal(body?.human_ask ?? body?.humanAsk);
        if (bornRestartRefusal) return json({ error: `human_ask: ${bornRestartRefusal}`, code: "unapplicable_field", fields: ["human_ask"] }, 400);
        if (!taskModelIsCurrent(body?.model, opts?.taskModelSnapshot?.() ?? null)) return json(staleTaskModelError(body?.model, opts?.taskModelSnapshot?.() ?? null), 400);
        try {
          // A reminder mirrored by the sync lands on the board of the project its
          // title names, not on the personal board the sync happens to post to.
          const byTitle = isReminderSyncSource(resolveCreatedSource(req, body)) && !body?.parentTaskId;
          const effectiveProjectId = resolveBoardId(projectId, body?.text, body?.description, byTitle);
          // Absent = the board's default machine (see `TaskService.create`);
          // null = this machine on purpose; an id must be a known machine, as on PATCH.
          const bornMachine = body?.machineId === undefined ? undefined
            : body.machineId === null || body.machineId === "" ? null
            : typeof body.machineId === "string" ? body.machineId : undefined;
          if (typeof bornMachine === "string" && !ctx.machineStore.get(bornMachine)) {
            return json({ error: `machineId "${bornMachine}" is not a known machine`, code: "unknown_machine" }, 400);
          }
          // THE CEILING ON AUTOMATIC CARDS: a repeat of an open card becomes a
          // quiet comment on it, and a card that blocks nothing is refused.
          const createdBy = resolveCreatedBy(req, body);
          // Same refusal as the session route: a node run's agent cannot open a top-level card here.
          if (!body?.parentTaskId && isAutomationCreator(createdBy) && topicIsNodeRun(ctx.db, knownTopicId(ctx.db, body?.originTopicId ?? body?.origin_topic_id))) return json(NODE_RUN_CREATE_REFUSAL, 409);
          const fingerprint = typeof body?.fingerprint === "string" ? body.fingerprint : null;
          // A step of a checklist is the agent's own plan, not a new card.
          const gate = body?.parentTaskId ? { kind: "proceed" as const } : gateAutomationCard(svc, {
            projectId: effectiveProjectId,
            text: typeof body?.text === "string" ? body.text : "",
            description: typeof body?.description === "string" ? body.description : null,
            createdBy,
            fingerprint,
            blocks: typeof body?.blocks === "string" ? body.blocks : null,
            source: resolveCreatedSource(req, body),
            kind: typeof body?.kind === "string" ? body.kind : null,
            rootsOnly: true,
            allowDuplicate: body?.allow_duplicate === true,
          });
          if (gate.kind === "refused") return json({ error: gate.error, code: gate.code }, gate.status);
          const bornRequires = parseRequires(body?.requires);
          if (!bornRequires.ok) return json({ error: bornRequires.error, code: "invalid_requires" }, 400);
          if (gate.kind === "merged") return json({ ...gate.task, merged: true, id: gate.task.id }, 200);
          const task = svc.create({
            projectId: effectiveProjectId,
            fingerprint: (gate.kind === "proceed" && "fingerprint" in gate ? gate.fingerprint : undefined) ?? fingerprint,
            text: body?.text,
            description: body?.description ?? null,
            priority: typeof body?.priority === "number" ? body.priority : undefined,
            assignedTo: typeof body?.assignee === "string" ? body.assignee : null,
            status: typeof body?.status === "string" ? body.status : undefined,
            parentTaskId: typeof body?.parentTaskId === "string" ? body.parentTaskId : null,
            planFirst: body?.planFirst === true,
            requires: bornRequires.value,
            model: typeof body?.model === "string" ? body.model : null,
            topicsRouting: typeof body?.topicsRouting === "boolean" ? body.topicsRouting : null,
            blockedByTaskId: typeof body?.blockedByTaskId === "string" ? body.blockedByTaskId : null,
            reuseBlockerContext: body?.reuseBlockerContext === true,
            machineId: bornMachine,
            // "This Mac only" at birth: the overflow dispatch never moves it.
            stayLocal: body?.stayLocal === true,
            stayLocalReason: typeof body?.stayLocalReason === "string" ? body.stayLocalReason : null,
            // Who opened it: the interface marks itself, anyone else is automation.
            createdBy,
            // Channel and acceptance bar as the caller declares them; the chat
            // it came from is DISPLAY only (a caller can name any id, so it
            // must never grant closing power: that stays server-set).
            createdSource: resolveCreatedSource(req, body),
            bar: typeof body?.bar === "string" ? body.bar : null,
            originTopicId: knownTopicId(ctx.db, body?.originTopicId ?? body?.origin_topic_id),
            // The Jarvis channel chat the work is followed in: display only, no wake and no state move.
            channelTopicId: knownTopicId(ctx.db, body?.channelTopicId ?? body?.channel_topic_id),
            // The workflow column it is born in; absent = the default column of its status.
            stage: typeof body?.stage === "string" ? body.stage : undefined,
            // A card born in review: the question for the person.
            humanAsk: typeof body?.human_ask === "string" ? body.human_ask
              : typeof body?.humanAsk === "string" ? body.humanAsk : undefined,
            humanAskClass: parseAskClass(body?.human_ask_class ?? body?.humanAskClass),
            // "Follow the board" / "yes" / "no" at birth; anything else = the
            // default ("board") the service already falls back to.
            autoMergeIntent: (() => {
              const v = body?.autoMergeIntent ?? body?.auto_merge_intent;
              return v === "yes" || v === "no" ? v : undefined;
            })(),
          });
          if (gate.kind === "proceed" && gate.warning) {
            try {
              svc.addComment({ taskId: task.id, author: "system", kind: "service", quiet: true, projectId: effectiveProjectId, content: gate.warning });
            } catch (err) { console.warn(`[Tasks] gate warning note failed for ${task.id}:`, err); }
          }
          // The card says which one it blocks: the note is where that card's thread learns it.
          const blocksId = typeof body?.blocks === "string" ? body.blocks.trim() : "";
          // Why the block was NOT wired, when it was refused (e.g. the new card is in backlog and
          // would never start): said in the response and on the blocked card, never swallowed.
          let blocksRefused: string | null = null;
          if (blocksId && isAutomationCreator(createdBy)) {
            try {
              const wired = noteAndWireBlocker(svc, { blockedId: blocksId, blockerId: task.id, projectId: effectiveProjectId, by: createdBy });
              if (wired) broadcastToAll({ type: "task:updated", projectId: effectiveProjectId, task: wired });
            } catch (err) {
              console.warn(`[Tasks] blocks note failed for ${task.id}:`, err);
              if (err instanceof TaskServiceError && err.code === "invalid_input") {
                blocksRefused = err.message;
                try {
                  svc.addComment({
                    taskId: blocksId, author: "system", kind: "service", quiet: true, projectId: effectiveProjectId,
                    content: `Card ${task.id} was opened as a blocker of this one but the block was NOT set: ${err.message}`,
                  });
                } catch { /* the response still carries the reason */ }
              }
            }
          }
          // THE BIRTH ATTACHMENTS, BEFORE THE DISPATCH.
          //
          // The board composer now takes images and files (paste, drop,
          // paperclip): they arrive inside the create and not through a
          // separate POST /comments, for one reason only. The dispatch fires
          // a few lines below, so a comment sent after the response would
          // race the kickoff and the agent would read the card without the
          // screenshot the task exists for. Written here, the files are on
          // the card before anybody picks it up.
          const bornMedia = filterMedia(body?.media) ?? [];
          if (bornMedia.length) {
            try {
              svc.addComment({
                taskId: task.id, author: signer, content: "Allegati al task.",
                media: bornMedia, projectId: effectiveProjectId, origin: actionOrigin,
              });
            } catch (err) { console.warn(`[Tasks] birth attachments failed for ${task.id}:`, err); }
          }
          broadcastToAll({ type: "task:created", projectId: effectiveProjectId, task });
          // Il titolo leggibile: vedi `titoloInSottofondo`. Vale per
          // ENTRAMBI i creatori — questa rotta e quella di `create_task`.
          titoloInSottofondo(task, effectiveProjectId);
          // Intake: il collegamento accettato si SCRIVE, nei due thread. Un
          // link muto è il modo in cui un feedback si perde — chi apre la card
          // bloccata deve leggere perché è ferma, e chi apre il bloccante deve
          // sapere che qualcuno lo aspetta. Best-effort: la nota non può far
          // fallire una create già andata a buon fine.
          try {
            const kind: LinkKind | null = task.parentTaskId ? "subtask" : task.blockedByTaskId ? "chain" : null;
            const targetId = task.parentTaskId ?? task.blockedByTaskId;
            if (kind && targetId && body?.intakeLink === true) {
              const target = svc.get(targetId, { projectId: effectiveProjectId });
              if (target) {
                const notes = linkNotes({
                  kind,
                  newTaskText: task.text,
                  targetText: target.task.text,
                  reason: typeof body?.intakeReason === "string" && body.intakeReason.trim()
                    ? body.intakeReason.trim()
                    : "Collegamento scelto dall'intake al momento della creazione.",
                });
                svc.addComment({ taskId: task.id, author: "system", content: notes.onNewTask, projectId: effectiveProjectId });
                svc.addComment({ taskId: targetId, author: "system", content: notes.onTargetTask, projectId: effectiveProjectId });
                const updatedTarget = svc.get(targetId, { projectId: effectiveProjectId });
                if (updatedTarget) broadcastToAll({ type: "task:updated", projectId: effectiveProjectId, task: updatedTarget.task });
              }
            }
          } catch (err) { console.warn(`[Tasks] intake link note failed for ${task.id}:`, err); }
          // A task born directly in Todo is the same "vai" signal as a drag
          // into Todo: same chip, same grace window — not a silent 10s wait
          // for the reconcile poll. No-op when auto-dispatch is off.
          if (dispatcher && task.status === "todo") dispatcher.onEnterTodo(effectiveProjectId, task.id);
          // Adding a STEP under an agent-bound root in review IS the
          // assignment — no "please also do X" comment ceremony: re-kick the
          // same agent with the new step. (Root mid-turn: the step just lands
          // in the tree; the open_subtasks gate keeps approve honest and the
          // resume prompt tells the agent to re-read its task.)
          try {
            if (dispatcher && task.parentTaskId) {
              const root = svc.boundRootOf(task.id);
              if (root && root.status === "review" && root.assignedTopicId) {
                const rejected = svc.reviewDecision({ taskId: root.id, by: signer, decision: "reject", projectId, origin: actionOrigin });
                broadcastToAll({ type: "task:updated", projectId, task: rejected });
                dispatcher.resume(root.id, `L'umano ha aggiunto un nuovo step al tuo task: "${task.text.slice(0, 80)}" (id=${task.id}). Lavoralo e marcalo done prima della consegna.`, { origin: PERSON })
                  .catch((err) => console.warn(`[Tasks] resume after add-step failed for ${root.id}:`, err));
              }
            }
          } catch { /* best-effort — the step itself is already created */ }
          return json(blocksRefused ? { ...task, blocksRefused } : task, 201);
        } catch (e) { return fail(e); }
      }
      return null;
    }

    // POST /api/boards/:projectId/tasks/:taskId/restore — il ritorno dalla
    // DELETE, che qui archivia. Stessa forma di `POST /api/projects/:id/restore`:
    // una rotta dedicata, non un campo della PATCH. Il broadcast è
    // `task:created` perché per chi guarda la board quella card NON c'era:
    // un `task:updated` su un id sconosciuto non fa comparire niente.
    const bRestore = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/restore");
    if (bRestore && method === "POST") {
      try {
        const task = svc.restore({ taskId: bRestore.taskId, projectId: bRestore.projectId });
        if (!task) return json({ error: "task not found", code: "not_found" }, 404);
        broadcastToAll({ type: "task:created", projectId: bRestore.projectId, task });
        return json(task);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/start-anyway — ask the
    // dispatcher to admit only this memory-held card, preserving its normal
    // claim and every gate other than the memory threshold.
    const bStartAnyway = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/start-anyway");
    if (bStartAnyway && method === "POST") {
      const projectId = decodeMemoryQueueRef(bStartAnyway.projectId);
      const taskId = decodeMemoryQueueRef(bStartAnyway.taskId);
      if (!projectId || !taskId) return json({ error: "invalid task reference", code: "invalid_reference" }, 400);
      const task = svc.get(taskId, { projectId })?.task;
      if (!task) return json({ error: "task not found", code: "not_found" }, 404);
      const startDispatcher = dispatcher as (TaskDispatcher & {
        startAnyway?: (projectId: string, taskId: string) => Promise<{ ok: boolean; code?: string }>;
      }) | undefined;
      if (!startDispatcher?.startAnyway) {
        return json({ error: "dispatcher unavailable", code: "dispatcher_unavailable" }, 503);
      }
      try {
        const result = await startDispatcher.startAnyway(projectId, taskId);
        if (!result.ok) {
          const code = result.code ?? "start_rejected";
          return json(
            { error: "task cannot be started", code },
            code === "not_found" || code === "task_not_found" ? 404 : 409,
          );
        }
        // `once` makes concurrent retries leave one trace on the card even
        // when the dispatcher correctly treats both requests as accepted.
        svc.addComment({
          taskId: task.id,
          projectId,
          author: "system",
          kind: "service",
          content: "Partita per scelta dell'utente.",
          once: true,
          origin: actionOrigin,
        });
        const updated = svc.get(task.id, { projectId })?.task ?? task;
        broadcastToAll({ type: "task:updated", projectId, task: updated });
        return json({ task: updated }, 202);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/stop — the human pulls the
    // plug on a running dispatch ("ho sbagliato qualcosa"). Order matters:
    // park FIRST (backlog + reason), THEN cut the turn — so when the aborted
    // turn's onTurnEnd fires it finds the task already moved and just drops
    // the chip instead of auto-requeueing a fresh attempt.
    const bStop = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/stop");
    if (bStop && method === "POST") {
      try {
        const got = svc.get(bStop.taskId, { projectId: bStop.projectId });
        if (!got) return json({ error: "task not found", code: "not_found" }, 404);
        // «Ferma» copre due fatti diversi: tagliare un turno che gira, e
        // togliere dalla coda una card che non e' mai partita. La riga nel
        // thread lo dice, perche' e' l'unica traccia che resta a chi torna a
        // guardare la card domani.
        const parked = detachLiveAgent(
          got.task,
          got.task.dispatchState === "queued" ? NOTE_UNQUEUED_BY_HUMAN : NOTE_STOPPED_BY_HUMAN,
          "user",
        );
        if (!parked) return json({ error: "no active agent on this task", code: "invalid_transition" }, 409);
        broadcastToAll({ type: "task:updated", projectId: bStop.projectId, task: parked });
        return json(parked);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/move — send the task (and its
    // subtree) to another board. Both boards get a broadcast so the source
    // drops the card and the target picks it up live.
    const bMove = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/move");
    if (bMove && method === "POST") {
      const body = (await readJSON(req)) as any;
      try {
        // A card that is only queued drops its queue entry (grace timer, chip) before
        // leaving; it re-enters todo on the new board below.
        if (dispatcher && svc.get(bMove.taskId)?.task?.dispatchState === "queued") dispatcher.onLeaveTodo(bMove.taskId);
        const task = svc.moveToProject({
          taskId: bMove.taskId,
          projectId: bMove.projectId,
          toProjectId: typeof body?.toProjectId === "string" ? body.toProjectId : "",
        });
        broadcastToAll({ type: "task:updated", projectId: bMove.projectId, task });
        if (task.projectId !== bMove.projectId) {
          broadcastToAll({ type: "task:updated", projectId: task.projectId, task });
          // A project-less (or re-homed) task sitting in todo becomes
          // dispatchable the moment it lands on a real board — same "vai"
          // signal as a drag into todo. No-op for the unassigned sentinel.
          if (dispatcher && task.status === "todo") dispatcher.onEnterTodo(task.projectId, task.id);
        }
        return json(task);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/merge — fonde questa card
    // dentro `intoTaskId`. La card fusa esce dalla board (archiviata), quindi
    // il client la toglie sull'evento e ridisegna la superstite col thread
    // cresciuto.
    const bMerge = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/merge");
    if (bMerge && method === "POST") {
      const body = (await readJSON(req)) as any;
      const into = typeof body?.intoTaskId === "string" ? body.intoTaskId : "";
      if (!into) return json({ error: "intoTaskId is required", code: "invalid_input" }, 400);
      try {
        const esito = svc.merge({
          taskId: bMerge.taskId,
          intoTaskId: into,
          projectId: bMerge.projectId,
          by: signer,
        });
        requestCardProcessStop(bMerge.taskId);
        // The merged card is archived exactly like a DELETE, so its tabs go the
        // same way: without this they stayed alive until the next boot sweep.
        // Its subtasks have already moved under the survivor, so the subtree
        // here is the merged card alone and the children keep their tabs.
        const torn = opts?.teardownTaskBrowserState?.(bMerge.taskId);
        broadcastToAll({
          type: "task:deleted", projectId: bMerge.projectId, taskId: bMerge.taskId,
          taskIds: torn?.taskIds ?? [bMerge.taskId],
        });
        broadcastToAll({ type: "task:updated", projectId: bMerge.projectId, task: esito.survivor });
        return json(esito);
      } catch (e) { return fail(e); }
    }

    // GET /api/boards/:projectId/duplicates — i gruppi di card che dicono la
    // stessa cosa, superstite in testa. È una LETTURA: non fonde niente.
    const bDupes = matchRoute(pathname, "/api/boards/:projectId/duplicates");
    if (bDupes && method === "GET") {
      const params = new URL(req.url).searchParams;
      // Di default solo le card APERTE. Misurato il 12/08: sulle 1.447 vive di
      // topics-app tutti i 14 gruppi stanno fra le `done`, cioè fra la storia.
      // Fondere la storia non alleggerisce il lavoro di nessuno, e allunga la
      // lista che un umano deve leggere prima di premere.
      const includeDone = params.get("includeDone") === "1";
      try {
        const tasks = svc.list({ scope: "project", projectId: bDupes.projectId });
        const scope = includeDone ? tasks : tasks.filter((t) => t.status !== "done");
        const groups = findDuplicateGroups(
          scope.map((t) => ({ id: t.id, text: t.text, description: t.descriptionPreview, createdAt: t.createdAt })),
        );
        return json({
          groups: groups.map((g) => ({
            survivor: { id: g.survivor.id, text: g.survivor.text },
            duplicates: g.duplicates.map((d) => ({ id: d.id, text: d.text })),
            minScore: Number(g.minScore.toFixed(3)),
          })),
          scanned: scope.length,
          includeDone,
        });
      } catch (e) { return fail(e); }
    }

    const bReview = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/review");
    if (bReview && method === "POST") {
      const body = (await readJSON(req)) as any;
      const decision = body?.decision === "approve" ? "approve" : body?.decision === "reject" ? "reject" : null;
      if (!decision) return json({ error: "decision must be 'approve' or 'reject'", code: "invalid_input" }, 400);
      // A task with red checks is not accepted by inattention: see
      // `checksRedGate`, which is the land's gate too.
      if (decision === "approve") {
        const gate = await checksRedGate(bReview.projectId, bReview.taskId, body?.force);
        if (gate) return gate;
        // "Done for me" means it goes to main. On a board with the CI phase an approval of a card whose
        // branch is not on main yet is a land: it enters the phase and closes when main confirms it.
        let cur = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task;
        // A UI card (or one whose brief asks for a sight-ok) is not approved through the API until a person
        // wrote their ok in the thread: no header counts, any API client can send it.
        {
          const hold = await sightOkHoldOf(svc.get(bReview.taskId, { projectId: bReview.projectId }), bReview.taskId, opts?.deliveryFiles, sightDelegationFor(svc, bReview.projectId, bReview.taskId));
          if (hold) return json({ error: hold, code: "visual_ok_missing" }, 409);
        }
        // A card in review with no delivery but a `prior_branch` (sent back to the queue, then returned to
        // review by hand) still holds that work: without the branch the approve skipped the CI phase and
        // closed `done` with the code off main (card af67140e). Put the branch back; the capture below
        // reads its commit, and an unreadable branch answers 409.
        if (cur && cur.status === "review" && !cur.deliveryBranch && cur.priorBranch?.trim() && body?.superseded !== true) {
          svc.setDeliveryBranch(bReview.taskId, cur.priorBranch.trim());
          cur = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? cur;
        }
        // A card that names a delivery branch closes or lands only over a delivery that exists (card
        // 09047c0e, 18/12: branch absent on origin, no commit, approved and closed `done` with the work
        // orphaned elsewhere). `superseded` and a land already witnessed on main are the exceptions; `force`
        // is not one (it overrides red checks, never a missing delivery). A null commit alone is not a missing
        // delivery (a reply-only or measure-only card closes as before): it is refused only over earlier code
        // of the card that main lacks (an earlier branch, `prior_commit`, a PR of its branches, even closed).
        if (cur && cur.status === "review" && cur.deliveryBranch && body?.superseded !== true && !landedOnMain(ctx.db, cur)) {
          const reread = () => svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? cur!;
          const guard = await approveDeliveryGuard(cur, async () => (await capturaConsegna(bReview.taskId)) ? reread() : null, deliveryProbe, priorWorkProbe);
          cur = guard.task;
          if (guard.refusal) return json(guard.refusal, 409);
        }
        // `force` is the person overriding a red: an explicit gesture, it does not go through the phase's bounce.
        // An approval WITH a comment is still an approval: it went done and landed straight, past the
        // phase (2882b9fb, 14/11, main red on the bundle). Only "Landa e pubblica" goes online directly.
        const said = typeof body?.comment === "string" ? body.comment.trim() : "";
        // "Already on main" is a merge a land saw, not a deduced `landed` (c2908b93): that one enters the phase.
        // Merge switch off and code to land: the card waits in review with the land spelled out. Shared by
        // the normal approve and by `force` (the red-checks override clears the checks gate only, never this).
        const holdForLand = (c: NonNullable<typeof cur>): Response | null => {
        const codeToLand = hasCodeToLand(c);
        if (codeToLand && !isLandActionLabel(said)) {
          let autoMergeOn = true;
          try { autoMergeOn = svc.getBoardSettings(bReview.projectId).dispatchAutoMerge; }
          catch (err) { console.warn("[review] board settings unreadable for", bReview.projectId, err); autoMergeOn = false; }
          if (!autoMergeOn) {
            try {
              svc.addComment({
                taskId: bReview.taskId, author: "system", kind: "comment",
                replaces: "Pronta per il land:",
                content:
                  "Pronta per il land: il merge automatico è spento per questa board " +
                  "(impostazioni della board, «Fondi su main quando la card arriva in Done»). " +
                  `Il lavoro resta sul branch \`${c.deliveryBranch}\`. ` +
                  "Premi «Landa su main» sulla card per fonderlo: la card chiude da sola quando main lo confermerà.",
              });
            } catch { /* the card stays in review below either way */ }
            const noted = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? c;
            broadcastToAll({ type: "task:updated", projectId: bReview.projectId, task: noted });
            return json(noted, 202);
          }
        }
          return null;
        };
        if (cur && cur.status === "review" && cur.deliveryBranch && body?.force === true
          && body?.superseded !== true && !isPublishActionLabel(said)) {
          const held = holdForLand(cur);
          if (held) return held;
        }
        if (cur && cur.status === "review" && cur.deliveryBranch && !landedOnMain(ctx.db, cur)
          && !isPublishActionLabel(said) && body?.force !== true
          // `superseded` says "this branch will never land": the CI phase would land it (card 619e3a6d,
          // 15/11, a branch holding a part a verifier had rejected went to the merge queue).
          && body?.superseded !== true) {
          // The words go in BEFORE the phase starts: written after, they would read as the person speaking up
          // during the phase, which stops it. Written twice they are one row (author + content dedupe).
          if (said && !isLandActionLabel(said)) {
            try { svc.addComment({ taskId: bReview.taskId, author: signer, content: said, projectId: bReview.projectId, origin: actionOrigin }); }
            catch { /* the phase is what matters */ }
          }
          // The guard above captured the commit and refused a missing delivery: what reaches here has a
          // commit, or a null commit with no earlier code of the card off main (a reply-only card), which
          // `enterCiPhase` declines on its own `!deliveryCommit` guard and `holdForLand` lets close.
          const curForCi = cur;
          if (enterCiPhase(bReview.projectId, bReview.taskId)) {
            return json(svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? curForCi, 202);
          }
          // `enterCiPhase` declined because this board's merge switch is off (`boardCiMode` reads
          // `dispatchAutoMerge` before anything else): the card still carries a commit nobody merged.
          // Falling through to the plain approve below would close it `done` with the work parked on
          // the branch and only a comment saying so — the drag-to-done path is guarded by
          // `enqueueLandOnDone` for exactly this switch, this one was not. The card stays in review,
          // with the land spelled out, same words as that guard's note.
          // Nothing to land (already on main, superseded, an empty or unfinished branch, a card with no
          // session) closes as before: `hasCodeToLand` is the SAME reading the client makes for the land
          // button, so a card never waits in review for a button nobody draws. The words of the land
          // button are the person asking for the land itself, which `interceptBoardAction` below queues.
          const held = holdForLand(curForCi);
          if (held) return held;
        }
      }
      try {
        const comment = typeof body?.comment === "string" ? body.comment : undefined;
        // "Landa e pubblica" = go online: accept + merge to main + push (deploy CI).
        // The agent may offer it at delivery; picking it runs the whole chain.
        // Publishing is a human PICK (this click), executed server-side — the agent
        // never pushes. Check BEFORE the land label (this is the superset action).
        if (isPublishActionLabel(comment)) {
          const { projectId, taskId } = bReview;
          // Publishing is landing plus the push: same gate, all the more so
          // (this is where the work leaves the machine). NO approval here: publishing IS landing plus
          // pushing, and the land closes the card once main confirms it (`settleLanded`).
          const gated = await gateThenLoadBeforeLand({ checksRedGate, svc, json }, projectId, taskId, body?.force);
          if ("response" in gated) return gated.response;
          // Land + push nello STESSO turno di coda: la pubblicazione spinge il
          // ramo corrente del checkout, quindi non deve mai partire mentre un
          // altro land ci sta mergiando sopra.
          // Publishing is the explicit "online now": it skips the CI phase (the push runs the CI on main).
          // Also the explicit gesture for a CI with NO verdict (docs/board-protocol.md): it carries `force`.
          const ticket = landDirect(projectId, taskId, { force: true });
          void landings.whenSettled(taskId)?.then(async (t) => {
            if (t.phase !== "settled") return; // il land è fallito: ha già parlato lui
            // …e «settled» vuol dire che il turno di coda è finito senza
            // eccezioni, non che il lavoro sia atterrato: un land `skipped`
            // arriva qui identico. Si spinge solo ciò che main ha confermato.
            const landedNow = svc.get(taskId, { projectId })?.task;
            if (landedNow?.landingState !== "landed") {
              svc.addComment({
                taskId, author: "system",
                content: "Pubblicazione NON eseguita: il land non è arrivato su main, quindi non c'è niente di nuovo da spingere.",
              });
              const cur0 = svc.get(taskId, { projectId })?.task;
              if (cur0) broadcastToAll({ type: "task:updated", projectId, task: cur0 });
              return;
            }
            const pub = await publishProject(projectId);
            svc.addComment({
              taskId, author: "system",
              content: pub.ok
                ? `Pubblicato: push di \`${pub.branch}\` su origin (deploy CI dove configurato).`
                : `Pubblicazione FALLITA: ${pub.error}. Il merge locale (se avvenuto) resta. Ripeti la pubblicazione col bottone Pubblica.`,
            });
            const cur = svc.get(taskId, { projectId })?.task;
            if (cur) broadcastToAll({ type: "task:updated", projectId, task: cur });
          });
          const queued = svc.get(taskId, { projectId })?.task ?? gated.task;
          return json({ ...queued, landing: ticket }, 202);
        }
        // The agent offers "Landa su main" as a quick-reply at delivery; picking
        // it arrives here as a reject-with-that-text. It is not a rejection and
        // not an approval: it is the answer to a question the SYSTEM asked, and
        // the system runs it. The five labels and what each one does live in
        // `interceptBoardAction`, because the drawer draws the same buttons on
        // a card that never reached review and they arrive on the comments
        // route instead of this one.
        {
          const intercepted = await interceptBoardAction(
            {
              svc, dispatcher, broadcast: broadcastToAll, enqueueLand,
              checksRedGate, json, by: signer,
              teardownTaskBrowserState: opts?.teardownTaskBrowserState,
              stopCardProcesses: opts?.stopCardProcesses,
            },
            { projectId: bReview.projectId, taskId: bReview.taskId },
            comment,
            { force: body?.force },
          );
          if (intercepted) return intercepted;
        }
        // The rejection text is written HERE first, so the row exists and has
        // an id before the resume that delivers it. `reviewDecision` writes
        // the same comment right after and the author+content dedupe makes
        // that second write a no-op, which is why the review_comment it keeps
        // is untouched.
        let rejectCommentId: string | null = null;
        if (decision === "reject" && comment) {
          try {
            rejectCommentId = svc.addComment({
              taskId: bReview.taskId, author: signer, content: comment,
              projectId: bReview.projectId, origin: actionOrigin,
            }).id;
          } catch { rejectCommentId = null; }
        }
        const prevStatus = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task.status;
        const task = svc.reviewDecision({
          taskId: bReview.taskId, by: signer, decision, comment,
          projectId: bReview.projectId, origin: actionOrigin,
        });
        if (prevStatus !== "done" && task.status === "done") requestCardProcessStop(bReview.taskId);
        broadcastToAll({ type: "task:updated", projectId: bReview.projectId, task });
        // Reject re-kicks the SAME agent tab with the human's feedback (a
        // "Serve te" answer routes through here too), so the conversation
        // resumes instead of a fresh agent spawning. reviewDecision already
        // moved it back to in_progress.
        // A card a NODE delivered is the exception: its run is closed and its work (the branch) lives on
        // that node, so resuming the topic bound to it starts an agent HERE, on this Mac, where the branch
        // is not ("the work is on the node, not here"). It goes back to todo, where the dispatcher launches
        // it again on its node with the thread (the comments route already does this for the same card).
        if (dispatcher && decision === "reject" && task.assignedTopicId && !isNodeCard(task)) {
          dispatcher.resume(bReview.taskId, comment ?? "", rejectCommentId ? { commentIds: [rejectCommentId], origin: PERSON } : { origin: PERSON })
            .catch((err) => console.warn(`[Tasks] resume after reject failed for ${bReview.taskId}:`, err));
        } else if (dispatcher && decision === "reject") {
          // No session to resume: the binding was released (a restart with
          // dispatch off, a requeue) before the human rejected. Left here the
          // card sits in_progress with nobody on it and nothing that will ever
          // claim it: `resume` returns on a missing topic, and the reconcile
          // skips a card with no dispatch chip. Read on 2026-09-04, four cards
          // at once, 40 minutes each before anyone noticed. Back to todo, where
          // the dispatcher claims it fresh with the thread (feedback included).
          try {
            const { task: backInQueue } = requeueUnboundReject(bReview.taskId, bReview.projectId);
            return json(backInQueue);
          } catch (err) {
            console.warn(`[Tasks] requeue after unbound reject failed for ${bReview.taskId}:`, err);
          }
        }
        // Approve = ACCEPT the task only (→ done, dependents claimable). It no
        // longer merges/builds/reaps "da sotto": landing is now an EXPLICIT step
        // — the agent's "Landa su main" option above, or POST …/land.
        // CHIUSA APPOSTA SENZA LANDARE, e la card deve poterlo dire.
        //
        // Un `approve` che non atterra lascia la card `unlanded` con un commit
        // vero: da fuori e' identico a una dimenticanza, quindi accende il chip
        // «non su main» e il contatore rosso in cima alla board, per sempre.
        // Misurato il 18/08/2026: tre card chiuse deliberatamente — due il cui
        // ramo portava il doppione di un cancello gia' su main, una in cui fra
        // due rimedi allo stesso guasto era stato scelto l'altro — tutte e tre
        // contate come debito. Un debito che nessuno intende pagare rende
        // inguardabile il contatore di quelli veri.
        //
        // `superseded: true` e' un gesto ESPLICITO di chi rivede, non una
        // deduzione: nessuno puo' sapere dal repo se un ramo fuori da main sia
        // stato scartato o dimenticato. L'audit poi non lo tocca piu'.
        if (decision === "approve" && body?.superseded === true) {
          try {
            svc.recordLandingState({
              taskId: bReview.taskId, state: "superseded", checkedAt: new Date().toISOString(),
            });
          } catch { /* la decisione conta piu' del suo timbro */ }
          // The one review door that says out loud "these branches will never
          // land": the drafts they opened and the branches they pushed go with
          // them, all of them, with no `landed` to spare.
          // A plain approval does not come through here, and must not - its
          // branch still holds work nobody has merged.
          void sweepRemoteDelivery(bReview.projectId, bReview.taskId,
            "Closed by the Topics board: the card was approved as superseded, this branch will not land.")
            .catch((err) => console.warn(`[land] remote cleanup after a superseded approval failed for ${bReview.taskId}:`, err));
        }
        if (dispatcher && decision === "approve" && task.status === "done") {
          dispatcher.onBlockerDone(bReview.taskId);
          // Accepted (not landed): the preview server is no longer needed.
          void opts?.teardownPreview?.(bReview.taskId).catch(() => {});
        }
        // Post-approve deploy PROPOSAL (never automatic): a board with
        // `deployCommand` set gets a comment + "Deploya ora" button here, the
        // same edge `enqueueLandOnDone` watches for the land side. No-op when
        // the board has no command configured.
        if (decision === "approve" && task.status === "done") {
          proposeDeployIfConfigured(bReview.projectId, bReview.taskId);
        }
        return json(task);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/land — explicit landing (merge
    // the branch to main, reap the worktree, rebuild the client if it changed).
    // Decoupled from approve: landing implies acceptance, so approve if still in
    // review, then land. Never online — publish stays a separate human action.
    //
    // Risponde `202`, non `200`, e la differenza non è cosmetica: il land è
    // ACCETTATO, non ancora avvenuto. Il `200` con la card dentro sembrava un
    // successo — ed è così che una raffica ne perdeva 16 su 20 senza che
    // nessuno se ne accorgesse. Nel corpo c'è `landing`, il ticket: la
    // posizione in coda adesso, e l'esito quando ci sarà (GET qui sotto).
    const bLand = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/land");
    if (bLand && method === "POST") {
      try {
        const task = svc.get(bLand.taskId, { projectId: bLand.projectId })?.task;
        if (!task) return json({ error: "task not found", code: "not_found" }, 404);
        // The body may be absent (a bare `POST` stays valid): it only
        // carries `force`.
        const landBody = (await readJSON(req)) as { force?: unknown } | null;
        // Same gate as `approve`, for the same reason said backwards:
        // landing is not a weaker acceptance, it is a stronger one. See
        // `checksRedGate`.
        const gate = await checksRedGate(bLand.projectId, bLand.taskId, landBody?.force);
        if (gate) return gate;
        // The land button is not a weaker approve: the same sight-ok gate holds here.
        const sightHold = await sightOkHoldOf(svc.get(bLand.taskId, { projectId: bLand.projectId }), bLand.taskId, opts?.deliveryFiles, sightDelegationFor(svc, bLand.projectId, bLand.taskId));
        if (sightHold) return json({ error: sightHold, code: "visual_ok_missing" }, 409);
        // ── L'ORDINE È IL DIFETTO ──────────────────────────────────────────
        //
        // Qui una card in `review` veniva APPROVATA — cioè portata a `done`,
        // subito e per sempre — e solo dopo si accodava il land, che è
        // asincrono e può non avvenire mai. Lo stato raccontava l'INTENZIONE.
        // Il 13/08 tre card (`92d61427`, `274d5425`, `95a6794f`) sono finite
        // in `done` coi rami mai arrivati su main, senza una riga di errore da
        // nessuna parte: sparite da review, nessuno le riguarda, e la potatura
        // delle worktree può portarsi via il ramo.
        //
        // Adesso la card NON si muove: resta dove sta finché il merge non è
        // confermato su main, e a quel punto la chiude `settleLanded` dentro
        // `landTask`. Un land che fallisce, o che non parte affatto, lascia la
        // card in review col motivo scritto nel thread.
        const ticket = enqueueLand(bLand.projectId, bLand.taskId, { force: landBody?.force === true, signer });
        const fresh = svc.get(bLand.taskId, { projectId: bLand.projectId })?.task ?? task;
        return json({ ...fresh, landing: ticket }, 202);
      } catch (e) { return fail(e); }
    }
    // GET …/land — com'è andata? Il ticket resta interrogabile anche molto
    // dopo che la richiesta di land si è chiusa: è la controparte del 202.
    if (bLand && method === "GET") {
      const ticket = landings.status(bLand.taskId);
      const open = ticket && (ticket.phase === "queued" || ticket.phase === "running");
      if (!open) {
        // In the CI phase the land is asked and not yet queued: say so, the 202 promised a ticket.
        // Ahead of an older SETTLED ticket too: a land that failed and was asked again entered the
        // CI phase, and handing back the old refusal made the second request look refused as well (14/11).
        const cur = svc.get(bLand.taskId, { projectId: bLand.projectId })?.task;
        if (cur?.stage === STAGE_CI && cur.status === "review") {
          return json({ landing: { taskId: bLand.taskId, phase: "queued", ahead: 0, queuedAt: null, settledAt: null, error: null, outcome: null, reason: "fase CI" }, pending: 0 });
        }
        if (!ticket) return json({ error: "no land was requested for this task", code: "not_found" }, 404);
      }
      return json({ landing: ticket, pending: landings.pending(bLand.projectId) });
    }

    // POST /api/boards/:projectId/tasks/:taskId/deploy — the HUMAN CLICK that
    // confirms a proposed deploy. This is the only door that runs a deploy
    // command: `proposeDeployIfConfigured` (post-approve) only ever writes the
    // proposal, never gets here on its own. 409 when there is nothing pending
    // (never proposed, or already running/deployed) — same shape as `/land`
    // when nothing needs landing.
    const bDeploy = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/deploy");
    if (bDeploy && method === "POST") {
      const { projectId, taskId } = bDeploy;
      try {
        const before = svc.get(taskId, { projectId })?.task;
        if (!before) return json({ error: "task not found", code: "not_found" }, 404);
        const claim = svc.beginDeploy({ taskId });
        if (!claim) {
          return json({
            error: "no deploy pending on this card (never proposed, or already running/done)",
            code: "invalid_transition",
          }, 409);
        }
        const running = svc.get(taskId, { projectId })?.task ?? before;
        broadcastToAll({ type: "task:updated", projectId, task: running });
        void runDeploy(projectId, taskId, claim.command);
        return json(running, 202);
      } catch (e) { return fail(e); }
    }

    // POST /api/boards/:projectId/tasks/:taskId/preview — «Ricattura evidenza»
    // su una card che è GIÀ in review. Fino a qui `prepareForReview` girava in
    // un punto solo, il bordo d'ingresso in review: una card che l'evidenza
    // l'ha persa (o non l'ha mai avuta) poteva riaverla solo uscendo da review
    // e rientrandoci — cioè svegliando un agente e bruciando un turno per una
    // foto. L'incidente dell'11/08 (i due cancelli hanno RITIRATO l'evidenza
    // falsa a 23 card, sei in attesa di giudizio) l'ha reso concreto.
    //
    // Questa route fa quella cosa e nient'altro: nessun `resume`, nessun
    // `dispatch`, nessun cambio di stato, `dispatch_attempts` intatto. L'esito
    // arriva sul canale `review-note`, che NON sveglia l'agente — un commento
    // umano invece farebbe reject+resume, cioè esattamente ciò che questa
    // azione esiste per evitare.
    const bPreview = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/preview");
    if (bPreview && method === "POST") {
      try {
        const before = svc.get(bPreview.taskId, { projectId: bPreview.projectId })?.task;
        if (!before) return json({ error: "task not found", code: "not_found" }, 404);
        if (before.status !== "review") {
          return json({
            error: "la ricattura dell'evidenza vale solo su un task in review",
            code: "invalid_transition",
          }, 409);
        }
        if (!opts?.preparePreview) {
          return json({ error: "preview manager unavailable", code: "unavailable" }, 503);
        }
        await opts.preparePreview(bPreview.taskId, { explain: true });
        // Rileggo DOPO: previewImage/output_url li scrive il preview manager
        // direttamente sul db, e la card deve aggiornarsi su ogni device.
        const task = svc.get(bPreview.taskId, { projectId: bPreview.projectId })?.task ?? before;
        broadcastToAll({ type: "task:updated", projectId: bPreview.projectId, task });
        return json({ task, previewImage: task.previewImage ?? null, outputUrl: task.outputUrl ?? null });
      } catch (e) { return fail(e); }
    }

    // RIGENERA IL TITOLO di una card che ce l'ha ancora mozzato.
    //
    // Il titolo leggibile lo ricava la board alla NASCITA della card
    // (`services/task-title.ts`), ma le card che c'erano gia' tengono quello
    // vecchio: sul database vivo erano 24, di cui 2 in review — le stesse due
    // che hanno fatto nascere questo lavoro. Una migration non serviva (il
    // titolo lo deve scrivere un modello, non uno UPDATE), e riscriverlo a
    // mano nel database sarebbe stato un gesto che nessuno puo' ripetere.
    //
    // Le guardie sono quelle della creazione, perche' e' la stessa decisione:
    // un titolo corto non si tocca, una risposta storta si scarta, e senza
    // modello non succede niente.
    const bTitle = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/retitle");
    if (bTitle && method === "POST") {
      const t = svc.get(bTitle.taskId, { projectId: bTitle.projectId })?.task;
      if (!t) return json({ error: "not_found" }, 404);
      const prov = opts?.namingProvider?.();
      if (!prov) return json({ ok: false, reason: "no_provider" });
      const migliore = await titoloMigliore(prov, { text: t.text, description: t.description });
      if (!migliore) return json({ ok: false, reason: "nothing_better", text: t.text });
      const aggiornata = svc.update({
        taskId: t.id, actor: "agent", by: "system",
        projectId: bTitle.projectId, patch: { text: migliore },
      });
      if (aggiornata) broadcastToAll({ type: "task:updated", projectId: bTitle.projectId, task: aggiornata });
      return json({ ok: true, text: migliore, before: t.text });
    }

    // A card an AGENT delivered to review has a pending review approval; one a
    // person moved to review by hand never had a run, so there is nothing to
    // requeue and a comment on it stays a note (tests/e2e/board-comment-live-update).
    const hasPendingDelivery = (taskId: string): boolean => {
      try {
        return !!ctx.db.query(
          "SELECT 1 FROM approvals WHERE task_id = ? AND approval_type = 'review' AND status = 'pending' LIMIT 1",
        ).get(taskId);
      } catch { return false; }
    };

    const bComments = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/comments");
    if (bComments && method === "POST") {
      const body = (await readJSON(req)) as any;
      try {
        let delivery: import('../../shared/task-comment-ack').TaskCommentAcknowledgement['delivery'] = 'note';
        // Only the interface writes a person's row: an agent credential or an unmarked caller never reads as a person's ok.
        const commentAuthor = signer;
        // Read BEFORE the comment is saved: the yes below has to know whether this card was still waiting for one.
        let sightOkWanted: string | null = null;
        // AN AGENT'S YES ON A CARD IN REVIEW IS REFUSED, NOT SAVED. It can never be the sight-ok
        // (only a person's word is), and saved as a plain comment it read as feedback: reject and
        // resume. On 15/12 an "ok" typed from the browser pane sent seven cards back to their agents
        // (card 0f97cbaa). An open question on the card is the exception: there the yes is an answer.
        if (commentAuthor !== PERSON_SIGNER && body?.quiet !== true && isSightOkYes(body?.content)) {
          const card = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
          const target = (dispatcher ? svc.boundRootOf(bComments.taskId) : null)?.id ?? bComments.taskId;
          if (card && card.status === "review" && !card.parentTaskId && !isLandedWork(card) && !card.archived && !pendingRoutedAsk(target)) {
            return json({
              error: "an ok written by an agent is not a person's sight-ok: nothing was saved and the card stays in review. Ask the person (ask_user_question with approve_task_ids on the option) or let them write it on the card",
              code: "agent_ok_refused",
            }, 403);
          }
        }
        if (commentAuthor === PERSON_SIGNER && body?.quiet !== true && isSightOkYes(body?.content)) {
          const got = svc.get(bComments.taskId, { projectId: bComments.projectId });
          if (got?.task.status === "review" && !got.task.parentTaskId && !isLandedWork(got.task) && !got.task.archived && !pendingRoutedAsk((dispatcher ? svc.boundRootOf(bComments.taskId) : null)?.id ?? bComments.taskId) && !(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("the sight-ok"), 403);
          sightOkWanted = await sightOkHoldOf(got, bComments.taskId, opts?.deliveryFiles);
          // A plain yes on a card in review is never feedback, whether or not the card waited for a sight-ok or a
          // person already decided its land: it lands the card instead of rejecting it and resuming the agent.
          // On 13/12 an "ok" on server-only cards (2e686774, f7778c9f) sent them back to in_progress.
          if (!sightOkWanted && got?.task.status === "review") sightOkWanted = "plain yes";
        }
        const comment = svc.addComment({
          taskId: bComments.taskId, author: commentAuthor, content: body?.content,
          mentions: Array.isArray(body?.mentions) ? body.mentions : undefined,
          media: filterMedia(body?.media),
          projectId: bComments.projectId, origin: actionOrigin,
          // THE GESTURE BELONGS ON THE ROW, not only in this handler.
          //
          // Until 2026-09-12 `quiet` existed solely as the early return a few
          // lines below: the agent stayed asleep, and the stored row came out
          // identical to a reply. A reader coming back to the thread could no
          // longer tell them apart - and `pendingQuestionComment` stops at the
          // first human word, so a note left under an open question took its
          // buttons away. Card f5805e88.
          quiet: body?.quiet === true,
        });
        const task = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
        broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task });
        // `quiet` = il commento è una ANNOTAZIONE, non una consegna all'agent.
        //
        // Tutto ciò che viene dopo questa riga esiste per DARE il commento a
        // chi lavora: la risposta a una domanda aperta, e per un task in
        // review il reject+resume che rimette la card in In Progress. È il
        // comportamento giusto per «rispondi all'agent», ed è l'unico che
        // c'era: chi voleva solo lasciare traccia di aver verificato una
        // consegna la rigettava senza saperlo, perché il bottone diceva
        // «Commenta» e faceva un'altra cosa.
        //
        // Con `quiet` il commento si salva e si trasmette (le due righe qui
        // sopra restano: la nota si vede sulla card e su ogni device) e la
        // rotta si ferma. Nessun reviewDecision, nessun resume, per qualunque
        // stato del root — il gesto quieto è quieto anche quando il task è in
        // corso o quando c'è una domanda in sospeso, perché una nota non è la
        // risposta a una domanda che nessuno ha detto di voler chiudere.
        if (body?.quiet === true) return json({ ...comment, delivery }, 201);
        // C'È UNA DOMANDA APERTA SU QUESTO TASK? Allora questo commento è la
        // RISPOSTA, e va a chi sta fermo ad aspettarla — che può essere il
        // coordinatore o una delle sue sessioni di lavoro. La consegna sblocca
        // quel rendez-vous e il turno riparte da solo: nessun tab da aprire,
        // nessun re-kick.
        //
        // ESCE QUI E NON PROSEGUE. Il blocco sotto è la strada dei commenti
        // normali, e per un task in review passa da `reviewDecision(reject)`:
        // su una sessione che sta già aspettando questa risposta sarebbe un
        // secondo canale che dice la stessa cosa in un altro modo, cioè la
        // risposta consegnata due volte.
        //
        // AND THE ANSWER NAMES THE QUESTION. `answerTo` is the id of the
        // comment the person clicked: if that is no longer the open question,
        // the yes is NOT delivered. Without this comparison a consent read on
        // one message sent another - two sessions of one task open two
        // confirmations, and the registry is keyed by TASK. A caller that
        // sends no `answerTo` (an older route, a comment written by hand)
        // answers the open question, which is the only one there can be: a
        // second question on a card that already has a live one is refused
        // upstream.
        //
        // AND A CLICK ON A BLOCK THAT IS NO LONGER ANSWERABLE IS NOT SILENCE.
        // When there is no open question at all, `answerTo` still names a
        // quick-reply block the person could see and press: the rendez-vous
        // behind it died (the send was refused and took its entry, the turn
        // was interrupted) while the comment kept its buttons. Left to fall
        // through, "Conferma" became an ordinary comment that re-kicked the
        // agent, and the card said nothing - measured, the person had every
        // reason to believe they had confirmed. Decided here, said after the
        // board actions below, which are quick replies of their own.
        let deadQuestionClick = false;
        {
          const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
          const target = root?.id ?? bComments.taskId;
          const answerTo = typeof body?.answerTo === "string" ? body.answerTo : undefined;
          const open = pendingRoutedAsk(target);
          const text = typeof body?.content === "string" ? body.content : "", mayConfirm = !isConfirmReply(text) || (await isVerifiedPerson(req, ctx.db));
          // A MAIL WAITING IN THE REGISTER is answered from its row: after a
          // restart nobody polls for this question any more, and the yes still
          // belongs to the message it was asked about (lib/outbound-mail-ledger.ts).
          if (mayConfirm && !open && answerPendingMailFromThread(answerTo, text)) {
            return json({ ...comment, delivery: 'answered' });
          }
          if (!open && answerTo) {
            deadQuestionClick = pressedADeadQuickReply(
              svc.get(bComments.taskId, { projectId: bComments.projectId })?.comments,
              answerTo,
              text,
            );
          }
          if (open && (mayConfirm || !routedAskIsConfirmation(target))) {
            const outcome = answerRoutedAsk(askRouting, target, String(body?.content ?? ""), { askId: answerTo });
            if (outcome.delivered) return json({ ...comment, delivery: 'answered' });
            if (outcome.stale) {
              // THE CARD SAYS SO. The comment is already saved, so without
              // this line the person clicked "Conferma" and nothing visible
              // happened: they would believe they had confirmed.
              try {
                svc.addComment({
                  taskId: bComments.taskId,
                  author: "system",
                  content: "Questa risposta era per una domanda che non e' piu' quella aperta su questa card: non e' stata consegnata e non e' partito niente. La domanda aperta adesso e' un'altra.",
                  projectId: bComments.projectId,
                  origin: actionOrigin,
                });
                const aggiornata = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
                if (aggiornata) broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: aggiornata });
              } catch { /* the line is an explanation: it never fails the saved comment */ }
              return json({ ...comment, delivery: 'note' });
            }
          }
        }
        // A SYSTEM LABEL CLICKED FROM THE DRAWER IS AN UPDATE, NEVER A TURN.
        // The quick replies of an open question are now drawn in every column,
        // so «Landa su main» (and the four parked-subtask answers) can arrive
        // on THIS route instead of the review one. Left to fall through, the
        // block below would hand the label's text to the agent and pay a whole
        // turn to move two cards. After `quiet` and after the routed
        // rendez-vous, because both of those are answers to somebody waiting.
        {
          const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
          const intercepted = await interceptBoardAction(
            {
              svc, dispatcher, broadcast: broadcastToAll, enqueueLand,
              checksRedGate, json, by: signer,
              teardownTaskBrowserState: opts?.teardownTaskBrowserState,
              stopCardProcesses: opts?.stopCardProcesses,
            },
            { projectId: bComments.projectId, taskId: root?.id ?? bComments.taskId },
            typeof body?.content === "string" ? body.content : "",
            { force: body?.force },
          );
          if (intercepted) return intercepted;
        }
        // A PERSON'S YES ON A CARD WAITING FOR THE SIGHT-OK LANDS IT. The comment above is that ok
        // (`hasSightOk` reads it); falling through would reject and resume the agent, whose
        // re-delivery moves `review_at` past it, so the ok never counted (card afc2db15). Same path
        // as the land button: the card stays in review and the land closes it.
        if (sightOkWanted && task && task.status === "review" && !task.parentTaskId && !isLandedWork(task) && !task.archived) {
          const landed = await landAfterPersonOk(bComments.projectId, bComments.taskId, actionOrigin);
          return json({ ...comment, delivery: 'note', ...(landed.landing ? { landing: landed.landing } : {}) }, 201);
        }
        if (deadQuestionClick) {
          try {
            svc.addComment({
              taskId: bComments.taskId,
              author: "system",
              content: DEAD_QUESTION_LINE,
              projectId: bComments.projectId,
              origin: actionOrigin,
            });
            const aggiornata = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
            if (aggiornata) broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: aggiornata });
          } catch { /* the line is an explanation: it never fails the saved comment */ }
          return json({ ...comment, delivery: 'note' });
        }
        // Answering on a STEP is answering the agent: when the subtree's
        // dispatch root sits in review ("serve te"), a human comment anywhere
        // under it re-kicks the same agent tab with the step reference — the
        // specific reply lives on the step's own thread, not necessarily on
        // the main task's. Best-effort: the comment above is already saved.
        try {
          const isStep = !!task?.parentTaskId;
          // A ROOT CARD IN REVIEW WITH NO SESSION TO RESUME is exactly what
          // an unbound `board_review reject` requeues (the `else if` branch
          // on the review route above): either a NODE delivered it
          // (`isNodeCard`, which needs that machine's row to still answer at
          // a `base_url` — a stale local row of this Mac is not a node) or a
          // local session was released before the comment arrived (no
          // `assignedTopicId`). `reviewDecision` settles the pending approval
          // as `rejected` — not the `expired` a plain status patch leaves —
          // and `requeueUnboundReject` is the SAME function the explicit
          // reject calls, so the two paths read the same in the thread. ROOT
          // ONLY: see the `else` below for why a STEP never takes this
          // branch.
          if (dispatcher && !isStep && task && task.status === "review" && !isLandedWork(task) && !task.archived
              && (isNodeCard(task) || (!task.assignedTopicId && hasPendingDelivery(task.id)))) {
            const rejected = svc.reviewDecision({
              taskId: task.id, by: signer, decision: "reject", projectId: bComments.projectId, origin: actionOrigin,
            });
            broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: rejected });
            const { queued } = requeueUnboundReject(task.id, bComments.projectId);
            if (queued) delivery = 'queued';
          } else {
            // A human comment on a dispatched task is DELIVERED to the agent, not
            // left as an unread note. Two live cases, both through resume():
            //  • review       → the agent is waiting: reject-with-text re-kicks it;
            //  • in_progress   → the agent is working: resume() BUFFERS the message
            //    mid-turn (pendingResume) and hands it over at the next turn
            //    boundary; if idle it continues immediately. This is the
            //    Claude-Code steering path — add a message while it runs and it
            //    picks it up.
            // …UNLESS THAT CARD IS ALREADY ON MAIN. The reject that re-kicks the
            // agent also wipes `landing_state`, so a comment on a landed card
            // (or on one of its steps) put an agent back to work over merged
            // content AND made the card stop saying it had landed. The comment
            // is already saved and broadcast above: on a landed card it stays a
            // note, and the card stays in review, where it is approvable.
            // A STEP NEVER REQUEUES ON ITS OWN: nothing dispatches a non-root
            // `todo` (the tick and `onEnterTodo` both read only root cards), so
            // a step with no live session to resume stays a `note` here, never
            // a `queued` that resumes nobody. The only thing a step's comment
            // can wake is its dispatch ROOT (`boundRootOf`, which climbs
            // through parents to the nearest one with a topic) — same target a
            // step's comment already woke before this fix, and the only
            // outcome this branch gives a step: resume the root, or an honest
            // `note` when the root has no topic either.
            const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
            if (dispatcher && root && root.assignedTopicId && !isLandedWork(root) && !root.archived
                && (root.status === "review" || root.status === "in_progress")) {
              if (root.status === "review") {
                const rejected = svc.reviewDecision({
                  taskId: root.id, by: signer, decision: "reject", projectId: bComments.projectId, origin: actionOrigin,
                });
                broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: rejected });
              }
              const text = typeof body?.content === "string" ? body.content : "";
              let msg = root.id === bComments.taskId
                ? text
                : `Commento sul tuo sottotask "${(task?.text ?? "").slice(0, 60)}" (id=${bComments.taskId}): ${text}`;
              // Attachments ride along as disk paths — the agent reads them
              // directly (screenshots, docs, mockups the human dropped in).
              if (comment.media.length) msg += `\nAllegati (file su disco, leggili): ${comment.media.join(" ")}`;
              // The envelope carries the id of the comment it delivers: those
              // words are already a row in the thread, and the anchor is what
              // lets a reader draw them once instead of twice.
              dispatcher.resume(root.id, msg, { commentIds: [comment.id], origin: PERSON })
                .catch((err) => console.warn(`[Tasks] resume after comment failed for ${root.id}:`, err));
              delivery = 'queued';
            }
          }
        } catch { /* the root may have moved meanwhile */ }
        return json({ ...comment, delivery }, 201);
      } catch (e) { return fail(e); }
    }

    const bItem = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId");
    if (bItem) {
      const { projectId, taskId } = bItem;
      if (method === "GET") {
        const got = svc.get(taskId, { projectId });
        if (!got) return json({ error: "task not found", code: "not_found" }, 404);
        // `?fields=children` is what a CARD asks for: it already has the row
        // and the window of comments that travels with the list, so the whole
        // thread is bytes it throws away. Measured on the live board on
        // 2026-09-07: 25 GET at board mount weighed 1.122.652 B, of which
        // 664.282 were comments, and the group repeats on every updatedAt
        // bump. The children stay WHOLE tasks: the card renders the work and
        // queue chips off `subtaskWork` and `queueReason`.
        if (new URL(req.url).searchParams.get("fields") === "children") return json({ children: got.children });
        return json(got);
      }
      if (method === "PATCH") {
        const body = (await readJSON(req)) as any;
        // I campi della CONSEGNA per primi: `parseTaskPatch` li rifiuterebbe
        // comunque, ma come "campo sconosciuto". Qui il rifiuto dice anche cosa
        // fare al posto suo (ripremere «Landa su main», che riallinea il ramo da
        // sé), e quella riga vale più del codice di stato.
        const noDelivery = rejectDeliveryPatch(body);
        if (noDelivery) return noDelivery;
        // Ogni altra chiave la legge `parseTaskPatch`, che conosce i nomi doppi
        // (`parent_task_id`, `output_url`) e rifiuta con 400 ciò che questa
        // rotta non sa applicare: `archived` archiviava zero card rispondendo
        // 200, ed è indistinguibile dall'aver funzionato. Vedi task-patch.ts.
        const parsed = parseTaskPatch(body, "human", acceptPreview, resolveReservedAskClasses());
        if (!parsed.ok) return json(unapplicableFieldsBody(parsed.errors), 400);
        if (isStaleModelChange(parsed.patch.model, () => svc.get(taskId, { projectId })?.task.model, opts)) return json(staleTaskModelError(parsed.patch.model, opts?.taskModelSnapshot?.() ?? null), 400);
        // THE MACHINE MUST EXIST. `machine_id` has a FK to `machines`, so an
        // unknown id would surface as a 500 with SQLite's own words; and a
        // TYPO would be worse than an error - the card would sit in the queue
        // waiting for a node nobody ever paired (KANBAN-76).
        if (typeof parsed.patch.machineId === "string" && parsed.patch.machineId) {
          if (!ctx.machineStore.get(parsed.patch.machineId)) {
            return json(
              { error: `machineId "${parsed.patch.machineId}" is not a known machine`, code: "unknown_machine" },
              400,
            );
          }
        }
        try {
          const prevTask = svc.get(taskId, { projectId })?.task;
          const prevStatus = prevTask?.status;
          // A card its owner closed does not leave Done because a script said so.
          // On 2026-11-10 an agent tidying the board PATCHed a closed card back to
          // backlog over the API, signed as the person, and it came back to review
          // with nobody having asked. The interface (a click) passes; a programmatic
          // caller must say it is deliberate with `X-Topics-Confirm-Reopen: 1`.
          if (
            prevTask?.status === "done" && prevTask.doneActor === "human"
            && parsed.patch.status !== undefined && parsed.patch.status !== "done"
            && actionOrigin !== "interface"
            && req.headers.get("X-Topics-Confirm-Reopen") !== "1"
          ) {
            return json(
              { error: "card closed by its owner: to reopen it from the API send the header X-Topics-Confirm-Reopen: 1", code: "closed_by_owner" },
              409,
            );
          }
          // Invalidate probe cache when output_url changes (new URL needs a fresh probe).
          if (parsed.patch.outputUrl !== undefined) {
            const old = svc.get(taskId, { projectId })?.task.outputUrl;
            if (old) invalidateProbeCache(old);
          }
          // A silent CI would hold the land of a card closed here: it stays in review instead of closing unmerged.
          const heldForCi = parsed.patch.status === "done" && prevStatus === "review" && deps.holdDoneForSilentCi(projectId, taskId);
          if (heldForCi) delete parsed.patch.status;
          let task = Object.keys(parsed.patch).length
            ? svc.update({ taskId, actor: "human", by: signer, projectId, origin: actionOrigin, patch: parsed.patch })
            : svc.get(taskId, { projectId })!.task;
          if (prevStatus !== "done" && task.status === "done") requestCardProcessStop(taskId);
          task = await captureDelivery(task, prevStatus);
          broadcastToAll({ type: "task:updated", projectId, task });
          emitReviewReadyEdge(broadcastToAll, projectId, task, prevStatus, undefined,
            () => svc.get(taskId)?.comments);
          triggerUrlProbe(taskId, task.outputUrl ?? null, projectId);
          // Auto-dispatch trigger: the human dragging a task INTO todo is the
          // "vai" signal; dragging it back OUT while still queued cancels it.
          // The dispatcher itself no-ops when auto_dispatch is off for the board.
          if (dispatcher && prevStatus !== task.status) {
            if (task.status === "todo") dispatcher.onEnterTodo(projectId, taskId);
            else if (prevStatus === "todo") dispatcher.onLeaveTodo(taskId);
            // Reaching done releases whatever was waiting on this task.
            if (task.status === "done") dispatcher.onBlockerDone(taskId);
          }
          // `done` deve voler dire ATTERRATO. Il land era un'azione a parte, e
          // chi trascinava una card in Done — il gesto più naturale che ci sia —
          // chiudeva il lavoro lasciandolo sul suo ramo, in silenzio. Misurato
          // il 10/08: 17 card chiuse in otto ore col contenuto NON su main,
          // verificato applicando i loro commit e guardando se restava qualcosa.
          //
          // …but the decision belongs to the BOARD, and it goes through
          // `enqueueLandOnDone`: this line took it as already made, citing a
          // `dispatchAutoMerge` that nobody consulted on this path. If the
          // land does start and fails (conflict, missing piece) `landTask`
          // writes that on the card and hands it back to the agent, which
          // beats a mute closure. Fire-and-forget: the PATCH does not wait on
          // git, or dragging a card would block the interface.
          // An ARCHIVED card going back to done is a restore (card 600feca6):
          // archiving already closed its branch as "will not land".
          const archived = (ctx.db.query("SELECT archived FROM tasks WHERE id = ?").get(taskId) as { archived?: number } | null)?.archived === 1;
          if (prevStatus !== "done" && task.status === "done" && task.deliveryBranch && !archived) {
            enqueueLandOnDone(projectId, taskId, task.deliveryBranch);
          }
          return json(task);
        } catch (e) { return fail(e); }
      }
      if (method === "DELETE") {
        try {
          // A card still the live blocker (blockedByTaskId) of an unfinished
          // dependent is refused BEFORE anything else: `archive()` throws the
          // same `blocks_live_dependent`, but by then the live agent below was
          // already killed and the open children already detached — a 409
          // that still left the damage behind (review feedback, 26/11).
          // Without `?withChildren=1` the open direct children are unhooked
          // below and stay on the board, so the precheck must not count a
          // dependent of theirs: it would make this card impossible to archive
          // for a blocker that is not going anywhere (review feedback, 26/11).
          const takesChildrenDown = new URL(req.url).searchParams.get("withChildren") === "1";
          const cause = stopCauseOf(req, req.headers.get(STOP_CAUSE_HEADER));
          const keepRemote = new URL(req.url).searchParams.get("keepRemote") === "1";
          try {
            svc.assertArchivable({ taskId, projectId, detachingOpenChildren: !takesChildrenDown });
          } catch (e) {
            // The kickoff tells every agent to self-link its next step with
            // `blockedByTaskId` (KANBAN-124), so a card in review almost
            // always still "blocks a live dependent" — and this same route is
            // how another machine's revoke or resend reaches us (C9, see
            // `deleteDelegatedBoardTask`). KANBAN-123's guarantee must hold
            // (the dependent keeps waiting, nothing here is archived), but a
            // MACHINE cause means revoked is a fact, not a request: the agent
            // still has to actually stop, or it keeps working for an origin
            // that already cancelled it (review feedback, 26/11, point 4).
            if (e instanceof TaskServiceError && e.code === "blocks_live_dependent" && cause !== "user") {
              const stuck = svc.get(taskId, { projectId });
              if (stuck && stuck.task.status !== "done") detachLiveAgent(stuck.task, NOTE_ARCHIVED_BY_HUMAN, cause);
            }
            throw e;
          }
          // Un task che sparisce dalla board si porta dietro il suo agente:
          // archiviare senza tagliare il turno lascia un agente che lavora per
          // nessuno (vedi `detachLiveAgent`). Prima di archiviare, quindi.
          const got = svc.get(taskId, { projectId });
          if (got) {
            if (got.task.status === "done") {
              // A done card is never parked: `release` would reopen it in
              // backlog with a false comment (card 47b63de2). A stream still
              // open on it is cut all the same, so no agent works for nobody.
              cutLiveTurn(got.task, NOTE_ARCHIVED_BY_HUMAN, cause);
            } else {
              // The server sends this DELETE itself for a delegation another
              // machine revoked, and says so: that stop is not a person's (C9).
              detachLiveAgent(got.task, NOTE_ARCHIVED_BY_HUMAN, cause);
            }
          }
          // Read BEFORE the archive: the sweep needs the delivery branch, and
          // it runs after, when the card is already off the board.
          const deliveryBranch = got?.task.deliveryBranch ?? null;
          // Archiving a parent used to take every child down with it: 52 cards
          // went on 08/11 when a person deleted grouping parents. Open children
          // are now unhooked and stay on the board as root cards; the response
          // names them. Detach, not 409: both client callers (card menu, the
          // «drop» choice) only read `ok` and have no UI to answer a refusal.
          // `?withChildren=1` keeps the old cascade for whoever really means it.
          const detachedTaskIds = takesChildrenDown
            ? []
            : svc.detachOpenChildren({ taskId, projectId });
          const archivedTaskIds = cardTreeIds(taskId);
          const task = svc.archive({ taskId, projectId });
          for (const archivedTaskId of archivedTaskIds) requestCardProcessStop(archivedTaskId);
          void opts?.teardownPreview?.(taskId).catch(() => {}); // reap preview on close
          // A card that leaves the board leaves its draft pull requests and its
          // origin branches too: nothing will ever land them, and nobody will
          // ever look at them again. No `landed` here - not one of these
          // branches is on its way into main, so every draft gets closed.
          // Not for a node archiving its OWN old run (`?keepRemote=1`): PR and branch are the origin card's (84514a12).
          if (!keepRemote) void sweepRemoteDelivery(projectId, taskId, "Closed by the Topics board: the card was archived, this branch will not land.", { extra: [deliveryBranch] })
            .catch((err) => console.warn(`[land] remote cleanup after an archive failed for ${taskId}:`, err));
          // Le tab del task se ne vanno con lui: un task archiviato è fuori
          // dalla board e la sua evidenza durevole è l'anteprima, non la tab
          // viva. DOPO l'archiviazione perché il sottoalbero è quello che
          // `archive` ha appena marcato, e PRIMA del broadcast perché il
          // frame porta gli id da dimenticare.
          const torn = opts?.teardownTaskBrowserState?.(taskId);
          broadcastToAll({ type: "task:deleted", projectId, taskId, taskIds: torn?.taskIds ?? [taskId] });
          for (const id of detachedTaskIds) {
            const moved = svc.get(id, { projectId })?.task;
            if (moved) broadcastToAll({ type: "task:updated", projectId, task: moved });
          }
          return json({ ok: true, task, detachedTaskIds });
        } catch (e) { return fail(e); }
      }
      return null;
    }
    return null;
  };
}
