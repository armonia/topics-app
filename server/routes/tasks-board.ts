/**
 * The human board API: `/api/boards/:projectId/...`, project-scoped, actor
 * "user". Moved out of `createTasksRouter` (server/routes/tasks.ts) as one
 * block, unchanged: the router still decides `isBoard` and hands the request
 * here, and every closure value the block used arrives through
 * `BoardRouteDeps` under the same name.
 */
import { boardAutonomy } from "../services/card-autonomy-reading";
import { conditionalJson } from "../lib/conditional-json";
import { boardListBody, parseDoneLimit } from "./board-list";
import { parseFrom } from "../../shared/list-page";
import { askClassRefusal, parseAskClass, restartAskRefusal } from "../../shared/ask-class";
import { resolveReservedAskClasses } from "../services/app-settings";
import type { AppContext } from "../types";
import { sharedTurnCeiling } from "../services/turn-ceiling";
import { currentDispatchBlock, MACHINE_HOT } from "../services/dispatch-block-signal";
import { titoloMigliore } from "../services/task-title";
import { NOTE_ARCHIVED_BY_HUMAN, NOTE_STOPPED_BY_HUMAN, NOTE_UNQUEUED_BY_HUMAN, PARKED_STOPPED, type TaskStatus } from "../../shared/board";
import { findDuplicateGroups } from "../../shared/task-similarity";
import { createOwnerRoutes } from "./tasks-owners";
import { approvalIsPersons } from "../services/step-owners";
import { parseTaskPatch, unapplicableFieldsBody, type FieldRead } from "./task-patch";
import { type AskRoutingDeps } from "../services/board-ask-routing";
import { PERSON } from "../services/turn-gate";
import { AUTO_PROJECT_ID, TaskServiceError, UNASSIGNED_PROJECT_ID, type Task, type TaskService } from "../services/tasks";
import { passQueueGate } from "../services/land-gate";
import { createApprovalCiGate } from "../services/approval-merge-group-gate";
import { archiveGate, archiveNoteOf } from "../services/owner-request";
import { sightOkHoldOf, sightDelegationFor } from "../services/visual-ok-gate";
import type { TaskDispatcher } from "../services/task-dispatcher";
import type { LandingQueue, LandingTicket } from "../services/landing-queue";
import { projectPathOfAnyId } from "../lib/project-identity";
import { createGitDeliveryProbe, createGitPriorWorkProbe } from "../services/approve-delivery-guard";
import { linkNotes, proposeLink, type LinkKind } from "../services/task-intake";
import { isTaskLabel } from "../../shared/task-labels";
import { stopCauseOf, STOP_CAUSE_HEADER, type StopCause } from "../lib/abort-cause";
import { ScheduledCardsError, type ScheduledCardsService } from "../schedule/cards-service";
import { recordSubjectNotice } from "../attention/owner-notices";
import { jobSubject } from "../../shared/attention";
import { invalidateProbeCache } from "../services/url-probe-cache";
import { staleTaskModelError, isStaleModelChange, taskModelIsCurrent } from "../services/task-model-catalog";
import { decodeMemoryQueueRef } from "../services/dispatch-memory-reference";
import { gateAutomationCard, isAutomationCreator, noteAndWireBlocker } from "../services/card-dedupe";
import { faultCardTarget, hasSeveralReporters, holdAutomatedClose, placeCureCard, recordReporter, settleCureCard } from "../services/card-cure-project";
import { isReminderSyncSource } from "../../shared/agent-card-contract";
import { NODE_RUN_CREATE_REFUSAL, topicIsNodeRun } from "../lib/node-run-create-gate";
import { knownTopicId, resolveCreatedBy, resolveCreatedSource } from "../lib/created-by";
import { resolveRequestSigner } from "../lib/request-signer";
import { isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { createPersonOkLand } from "../services/person-ok-land";
import { STAGE_CI } from "../../shared/workflow";
import { answerCardQuestions, cardAnswerDeps } from "../services/card-answers";
import type { TasksRouterOpts, emitReviewReadyEdge } from "./tasks";
import { parseRequires } from "../services/machine-capabilities";
import { createBoardSettingsRoutes } from "./tasks-board-settings";
import { createBoardFeedbackRoutes } from "./tasks-board-feedback";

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
  targetBoard: (rawBoardId: string) => string;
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
    targetBoard,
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

  const approvalCi = createApprovalCiGate({ db: ctx.db, svc, repoPathOf: repoPathOfProject, json, broadcastToAll, ports: opts?.approvalCiPorts });
  const checksAndQueueGate = async (projectId: string, taskId: string, force: unknown) =>
    (await checksRedGate(projectId, taskId, force)) ?? (await approvalCi(projectId, taskId, force)).response;

  const { landAfterPersonOk, approveCardAsPerson, approvableCards } = createPersonOkLand({ db: ctx.db, svc, checksRedGate: checksAndQueueGate, json, enqueueLand, broadcastToAll, boardOfSession });
  // A person's answer in a chat that names this card (lib/chat-card-approval.ts), and the panel's
  // look at the same cards before the click.
  ctx.approveCardAsPerson = approveCardAsPerson;
  ctx.approvableCards = approvableCards;

  const ownerRoutes = createOwnerRoutes({ ctx, dispatcher, opts, matchRoute, json, readJSON, broadcastToAll, svc, fail, cutLiveTurn, capturaConsegna });
  /** KANBAN-RECON-03, 04: where the approval is a person's, every door that approves or merges is theirs alone. */
  const personsApproval = (req: Request, taskId: string): Response | null =>
    !isPersonByInterface(req, ctx.db) && approvalIsPersons(ctx.db, taskId) ? json(personOnlyBody("approving this card"), 403) : null;
  const boardSettingsRoutes = createBoardSettingsRoutes({ ctx, dispatcher, opts, matchRoute, json, readJSON, broadcastToAll, svc, fail });
  const feedback = createBoardFeedbackRoutes({
    ctx, dispatcher, opts, matchRoute, json, readJSON, broadcastToAll, svc, fail,
    askRouting, landings, filterMedia, checksRedGate, enqueueLand, enterCiPhase, landDirect,
    publishProject, proposeDeployIfConfigured, sweepRemoteDelivery, capturaConsegna,
    approvalCi, landAfterPersonOk, personsApproval, requestCardProcessStop, deliveryProbe, priorWorkProbe,
  });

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
          const card = scheduledCards.create({ projectId, text, status, labels, cron, timeZone, enabled });
          // It stays reserved, but whoever expects it to run has to hear that it will not yet.
          if (card.awaitingOwner) recordSubjectNotice({ subject: jobSubject(card.id), title: `The scheduled card "${card.text}" is waiting for your signature`, body: "It will not run until you switch it on.", dedupeKey: `scheduled-card:${card.id}`, lights: false });
          return json(card, 201);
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

    // Who does each step, "I'll take it", "give it back": `tasks-owners.ts`.
    const ownerAnswer = await ownerRoutes(req, pathname, method);
    if (ownerAnswer !== undefined) return ownerAnswer;

    // Night status, workflow, delegated sight-oks and settings: `tasks-board-settings.ts`.
    const settingsAnswer = await boardSettingsRoutes(req, pathname, method);
    if (settingsAnswer !== undefined) return settingsAnswer;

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
          // Revalidated: the board is re-read on task events and mostly answers the same list.
          return conditionalJson(req, boardListBody(svc, {
            projectId, status: asTaskStatus(status), labels: parseLabelsParam(params.get("labels")),
            archived, doneLimit: parseDoneLimit(params.get("doneLimit")), from: parseFrom(params.get("from")),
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
          const resolvedBoard = resolveBoardId(projectId, body?.text, body?.description, byTitle);
          // A step of a card already on that board follows its parent, wherever it is.
          const onParentBoard = typeof body?.parentTaskId === "string" && svc.get(body.parentTaskId)?.task.projectId === resolvedBoard;
          const openedOn = onParentBoard ? resolvedBoard : targetBoard(resolvedBoard);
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
          // A fault card goes where its cure is, one per fault (`card-cure-project.ts`).
          const cure = body?.parentTaskId ? null : placeCureCard(ctx.db, svc, {
            projectId: openedOn, text: typeof body?.text === "string" ? body.text : "",
            description: typeof body?.description === "string" ? body.description : null,
            cureRepo: typeof body?.cure_repo === "string" ? body.cure_repo : null,
            createdBy, fingerprint, allowDuplicate: body?.allow_duplicate === true,
          });
          if (cure?.kind === "merged") {
            if (cure.movedFrom) broadcastToAll({ type: "task:updated", projectId: cure.movedFrom, task: cure.task });
            broadcastToAll({ type: "task:updated", projectId: cure.task.projectId, task: cure.task });
            return json({ ...cure.task, id: cure.answerId, merged: true }, 200);
          }
          const effectiveProjectId = cure?.projectId ?? openedOn;
          // A step of a checklist is the agent's own plan, not a new card.
          const gate = body?.parentTaskId ? { kind: "proceed" as const } : gateAutomationCard(svc, {
            projectId: effectiveProjectId,
            text: typeof body?.text === "string" ? body.text : "",
            description: typeof body?.description === "string" ? body.description : null,
            createdBy,
            fingerprint: cure?.fingerprint ?? fingerprint,
            noNearTitle: cure?.pending,
            blocks: typeof body?.blocks === "string" ? body.blocks : null,
            source: resolveCreatedSource(req, body),
            kind: typeof body?.kind === "string" ? body.kind : null,
            rootsOnly: true,
            allowDuplicate: body?.allow_duplicate === true, keepClosedWhenNothingNew: !cure?.fingerprint,
          });
          if (gate.kind === "refused") return json({ error: gate.error, code: gate.code }, gate.status);
          const bornRequires = parseRequires(body?.requires);
          if (!bornRequires.ok) return json({ error: bornRequires.error, code: "invalid_requires" }, 400);
          if (gate.kind === "merged") return json({ ...gate.task, merged: true, id: gate.task.id }, 200);
          const task = svc.create({
            projectId: effectiveProjectId,
            fingerprint: cure?.fingerprint ?? (gate.kind === "proceed" && "fingerprint" in gate ? gate.fingerprint : undefined) ?? fingerprint,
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
          if (cure) recordReporter(ctx.db, task.id, task.id, fingerprint);
          if (gate.kind === "proceed" && gate.warning) {
            try {
              svc.addComment({ taskId: task.id, author: "system", kind: "service", quiet: true, projectId: effectiveProjectId, content: gate.warning });
            } catch (err) { console.warn(`[Tasks] gate warning note failed for ${task.id}:`, err); }
          }
          // The card says which one it blocks: the note is where that card's thread learns it.
          const blocksId = typeof body?.blocks === "string" ? body.blocks.trim() : "";
          if (blocksId && isAutomationCreator(createdBy)) {
            try {
              const wired = noteAndWireBlocker(svc, { blockedId: blocksId, blockerId: task.id, projectId: effectiveProjectId, by: createdBy });
              if (wired) broadcastToAll({ type: "task:updated", projectId: effectiveProjectId, task: wired });
            } catch (err) { console.warn(`[Tasks] blocks note failed for ${task.id}:`, err); }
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
                if (rejected.status === "in_progress") dispatcher.resume(root.id, `L'umano ha aggiunto un nuovo step al tuo task: "${task.text.slice(0, 80)}" (id=${task.id}). Lavoralo e marcalo done prima della consegna.`, { origin: PERSON })
                  .catch((err) => console.warn(`[Tasks] resume after add-step failed for ${root.id}:`, err));
              }
            }
          } catch { /* best-effort — the step itself is already created */ }
          return json(task, 201);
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
        // Starting a card the heat holds is a person's decision, never an agent's.
        const hot = currentDispatchBlock()?.reason === MACHINE_HOT;
        if (hot && !isPersonByInterface(req, ctx.db)) return json(personOnlyBody("starting a card held for load"), 403);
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
        // Its first turn would otherwise wait at the turn ceiling for the same heat.
        const topicId = svc.get(task.id, { projectId })?.task.assignedTopicId;
        if (hot && topicId) sharedTurnCeiling()?.release("topic:" + topicId.slice(0, 8));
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
        const named = typeof body?.toProjectId === "string" ? body.toProjectId.trim() : "";
        // Resolved and checked BEFORE the queue entry is touched: a refused move changes nothing.
        const card = named === AUTO_PROJECT_ID ? svc.get(bMove.taskId)?.task : null;
        const toProjectId = named ? targetBoard(card ? resolveBoardId(named, card.text, card.description) : named) : "";
        // A card that is only queued drops its queue entry (grace timer, chip) before
        // leaving; it re-enters todo on the new board below.
        if (dispatcher && svc.get(bMove.taskId)?.task?.dispatchState === "queued") dispatcher.onLeaveTodo(bMove.taskId);
        const task = svc.moveToProject({
          taskId: bMove.taskId,
          projectId: bMove.projectId,
          toProjectId,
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
        const gate = archiveGate(req, ctx.db, svc, { note: body?.note, signer });
        gate.check(bMerge.taskId);
        const esito = svc.merge({
          taskId: bMerge.taskId,
          intoTaskId: into,
          projectId: bMerge.projectId,
          by: signer,
        });
        gate.record(bMerge.taskId);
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

    // GET /api/boards/:projectId/autonomy — how many cards reached `done` on their own in the last 7 days.
    const bAutonomy = matchRoute(pathname, "/api/boards/:projectId/autonomy");
    if (bAutonomy && method === "GET") {
      try {
        return json(await boardAutonomy(ctx.db, bAutonomy.projectId));
      } catch (e) { return fail(e); }
    }

    // The review decision: `tasks-board-feedback.ts`.
    const reviewAnswer = await feedback.review(req, pathname, method, { signer, actionOrigin });
    if (reviewAnswer !== undefined) return reviewAnswer;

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
        const refused = personsApproval(req, bLand.taskId);
        if (refused) return refused;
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
        const queue = await passQueueGate({ checksRedGate, queueGate: approvalCi }, bLand.projectId, bLand.taskId, landBody?.force);
        if ("response" in queue) return queue.response;
        const ticket = enqueueLand(bLand.projectId, bLand.taskId, { force: queue.force === true, signer });
        const fresh = svc.get(bLand.taskId, { projectId: bLand.projectId })?.task ?? task;
        return json({ ...fresh, landing: ticket, ...(queue.warning && { approvalWarning: queue.warning }) }, 202);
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
          // The last settled land stays readable: a conflict or a failure of the land that left the phase must not vanish behind "fase CI".
          const last = ticket && ticket.phase !== "queued" && ticket.phase !== "running" && ticket.outcome && ticket.outcome !== "landed" ? ticket : null;
          return json({ landing: { taskId: bLand.taskId, phase: "queued", ahead: 0, queuedAt: null, settledAt: null, error: null, outcome: null, reason: "fase CI" }, lastLanding: last, pending: 0 });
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

    // The answers to what the card asks while its agent works (KANBAN-ASK-WORKING-01), all of them in one call.
    const bAnswers = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/answers");
    if (bAnswers && method === "POST") {
      // Only the interface signs as a person: an agent cannot answer in their place.
      if (signer !== PERSON_SIGNER) return json({ error: "only a person answers a question asked to them", code: "agent_answer_refused" }, 403);
      try {
        const body = (await readJSON(req)) as { answers?: unknown } | null;
        const outcome = answerCardQuestions(
          cardAnswerDeps(ctx, { svc, dispatcher, requeue: (taskId, projectId) => { requeueUnboundReject(taskId, projectId); } }),
          { projectId: bAnswers.projectId, taskId: bAnswers.taskId, signer, origin: actionOrigin }, body?.answers,
        );
        return outcome.ok ? json(outcome.task) : json({ error: outcome.error, code: outcome.code }, outcome.status);
      } catch (e) { return fail(e); }
    }

    // The comment thread: `tasks-board-feedback.ts`.
    const commentAnswer = await feedback.comments(req, pathname, method, { signer, actionOrigin });
    if (commentAnswer !== undefined) return commentAnswer;

    const bItem = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId");
    if (bItem) {
      let { projectId, taskId } = bItem;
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
        // An automation may hold the id and board it got before its fault card was moved or folded.
        const fault = actionOrigin !== "interface" ? faultCardTarget(ctx.db, taskId) : null;
        if (fault) ({ projectId, taskId } = fault);
        // Ogni altra chiave la legge `parseTaskPatch`, che conosce i nomi doppi
        // (`parent_task_id`, `output_url`) e rifiuta con 400 ciò che questa
        // rotta non sa applicare: `archived` archiviava zero card rispondendo
        // 200, ed è indistinguibile dall'aver funzionato. Vedi task-patch.ts.
        const parsed = parseTaskPatch(body, "human", acceptPreview, resolveReservedAskClasses());
        if (parsed.ok && parsed.patch.status === "done") {
          const refused = personsApproval(req, taskId);
          if (refused) return refused;
        }
        // The card's `approval` choice (KANBAN-RECON-03): only `no` tightens, anything else can take the person away.
        if (parsed.ok && parsed.patch.autoMergeIntent !== undefined) {
          const before = svc.get(taskId, { projectId })?.task.autoMergeIntent;
          if (parsed.patch.autoMergeIntent !== before) {
            const allowed = parsed.patch.autoMergeIntent === "no" ? isPersonByInterface(req, ctx.db) : await isVerifiedPerson(req, ctx.db);
            if (!allowed) return json(personOnlyBody("changing who approves the merge"), 403);
          }
        }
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
          if (fault && parsed.patch.status === "done" && holdAutomatedClose(ctx.db, svc, fault, bItem.taskId)) delete parsed.patch.status;
          // One runner's facts do not replace the card the others share: they are a comment on it.
          if (fault && parsed.patch.description && prevTask?.description?.trim() && hasSeveralReporters(ctx.db, taskId)) {
            svc.addComment({ taskId, author: "system", kind: "service", quiet: true, once: true, projectId, content: parsed.patch.description });
            delete parsed.patch.description;
          }
          if (fault && taskId !== bItem.taskId) delete parsed.patch.text;
          let task = Object.keys(parsed.patch).length
            ? svc.update({ taskId, actor: "human", by: signer, projectId, origin: actionOrigin, patch: parsed.patch })
            : svc.get(taskId, { projectId })!.task;
          // The maintainer sends the description after the create: only now can a fault card find its cure.
          const settled = actionOrigin !== "interface" && parsed.patch.description ? settleCureCard(ctx.db, svc, taskId) : null;
          if (settled) {
            const { task: home, absorbed, movedFrom } = settled;
            if (absorbed) {
              dispatcher?.onLeaveTodo(absorbed.id);
              broadcastToAll({ type: "task:deleted", projectId: absorbed.projectId, taskId: absorbed.id, taskIds: [absorbed.id] });
            }
            if (movedFrom) broadcastToAll({ type: "task:updated", projectId: movedFrom, task: home });
            broadcastToAll({ type: "task:updated", projectId: home.projectId, task: home });
            if (movedFrom && home.status === "todo") dispatcher?.onEnterTodo(home.projectId, home.id);
            // The caller keeps the id it has: that is what tells its recovery from the others'.
            return json({ ...home, id: bItem.taskId, merged: !!absorbed });
          }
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
          return json(fault ? { ...task, id: bItem.taskId } : task);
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
          const gate = archiveGate(req, ctx.db, svc, { note: await archiveNoteOf(req), signer, cause });
          gate.check(taskId, { withChildren: takesChildrenDown });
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
          gate.record(taskId);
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
