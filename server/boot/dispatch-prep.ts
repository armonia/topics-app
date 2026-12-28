/**
 * Everything the task dispatcher is built from: the task service, delivery hooks, node and cloud clients, memory signals.
 */
import { readAgents, registryHome } from "../agents/registry";
import { homedir } from "node:os";
import { createLandingQueue } from "../services/landing-queue";
import { branchAheadOfMain } from "../services/own-branch";
import { resolveStateDir } from "../lib/data-dir";
import { cloudOffReason, setCloudCapacityReader } from "../providers/claude-cloud/capacity";
import { claudeReadingOf } from "../usage/quota-readings";
import { isClientFolder } from "../usage/hub-project-budget";
import { cachedQuotaReader, createCloudAccountRotation, listSwitcherCloudAccounts } from "../providers/claude-cloud/accounts";
import { cloudConfigDirs, cloudQuotaLeft, switcherAccountQuota } from "../providers/claude-cloud/creds";
import { setCloudPaceMemory } from "../usage/cloud-pace-memory";
import { cloudLaunchAccounts, cloudPaceHoldReason, cloudSeats, currentCloudPace, currentCloudSessionLimit, pacedSlots, resetCloudPaceCache, setCloudPaceSeats } from "../usage/cloud-pace";
import { runtimeStatePath } from "../lib/runtime-state";
import { CLAUDE_CLOUD_PACE, CLAUDE_CLOUD_RUNS, instanceEntryPath } from "../lib/instance-files";
import { createSwapFreezeLedger, fileLedgerIo, thawLedgerAtBoot } from "../services/swap-freeze-ledger";
import { createMemoryPressureSignal } from "../services/memory-pressure";
import { readStartTimes } from "../lib/process-snapshot";
import { setBackgroundTree } from "../lib/low-priority";
import { existsSync } from "fs";
import { setTerminalMemPressure, setChildAdmissionPreview, liveTerminalCwds } from "../routes/terminal";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { releaseWakingTasks } from "../services/tasks-wake";
import { configureChannelOriginCards } from "../lib/channel-origin-cards";
import { createCardAction } from "../schedule/card-action";
import { createScheduledCardsService } from "../schedule/cards-service";
import { createScheduleEngine, DEFAULT_MAX_CONCURRENT, type TickResult } from "../schedule/engine";
import { createCommandAction } from "../schedule/command-action";
import { createAgentAction } from "../schedule/agent-action";
import { createWorkflowAction } from "../schedule/workflow";
import { syncAutomationAttention, type AutomationBell } from "../schedule/attention-sync";
import { buildAgentJobTopic } from "../schedule/agent-job-topic";
import { createAgentChatDoor } from "../schedule/agent-chat-door";
import { agentChatPin } from "../schedule/unsigned-start";
import { getDefaultProviderName } from "../providers";
import { createRegistryRunner } from "../schedule/command-runner";
import { createJobsService } from "../schedule/jobs-service";
import { createScheduleDelivery } from "../schedule/deliver/wiring";
import { startMailInbox } from "../mail/inbox/wiring";
import { startMailRules } from "../mail/rules/wiring";
import { startMailWaits } from "../mail/waits/wiring";
import { createPrWaits, ghPrReader } from "../pr-waits/service";
import { createLocalWaits } from "../local-waits/service";
import { recordSubjectNotice } from "../attention/owner-notices";
import { closeHold, openHold, turnEnded } from "../attention/store";
import { noteExternalWaitChanged } from "../attention/external-waits";
import { jobSubject } from "../../shared/attention";
import { createExternalSessionsService } from "../services/external-sessions";
import { type AgentWorktreeDeps } from "../services/worktree-for-agent";
import { isChecksHold as isChecksHoldOf } from "../services/checks-lights";
import { availableMemGB, localMemoryMeasurable, probeVm, setAvailableMemReader } from "../services/dispatch-capacity";
import { createMemSignal, fileMemSampleStore, type MemSampleStore, type MemSignal } from "../services/mem-signal";
import type { ReadText } from "../lib/available-memory";
import { OUR_APP_MARKERS } from "../services/memory-owners";
import { createMemoryOwnersReader } from "../services/memory-owners-probe";
import { createDispatchMemoryHistory } from "../services/dispatch-memory-history";
import { createDispatchMemoryInputs } from "../services/dispatch-memory-inputs";
import { freezableRuns } from "../services/budget-governor";
import { makeSheetWriter } from "../services/delivery-sheet";
import { listOwnedScripts } from "../routes/processes";
import { commitStatusFromRepo } from "../services/branch-status";
import { createTaskAttemptStore } from "../services/task-attempts";
import { classifyLanding } from "../services/landing-audit";
import { createTranscriptUsageReader } from "../services/transcript-usage";
import { createDispatchUsageReader } from "../services/dispatch-usage";
import { setTranscriptUsageReader } from "../services/session-consumption-wiring";
import { DETACHED_TOPIC_AUTONOMY } from "../lib/session-control-core";
import { buildProjectCandidates, resolveProjectPath } from "../services/project-path-resolver";
import { SERVER_VERSION } from "../ws-capabilities";
import { resolveAgentRuntime } from "../services/app-settings";
import { createWorktreeGcRunner } from "../services/worktree-gc-runner";
import { sweepReportDir } from "../services/worktree-idle-sweep";
import { announceCleanup } from "../services/cleanup-announce";
import { getAppSettings } from "../services/app-settings";
import { folderTrash, usesSystemTrash } from "../services/topics-trash";
import { createWorktreeOfTask } from "../services/task-worktree";
import { ownedWorktreeRoots } from "../services/worktree-root";
import { hostname as osHostname } from "node:os";
import { createNodeClient, readNodeToken } from "../services/node-client";
import { createNodeBranchPlanter } from "../services/node-branch-plant";
import { projectPathOfAnyId } from "../lib/project-identity";
import { CloudApi, cloudApiIsReal } from "../providers/claude-cloud/api";
import { credentialsFor } from "../providers/claude-cloud/creds";
import { recordSystemNotice } from "../attention/system-notices";
import { createMacBridgeWiring } from "./mac-bridge-wiring";
import { createCloudGate } from "../providers/claude-cloud/gate";
import { CLOUD_NODE_BASE_URL, CLOUD_NODE_HOST, CLOUD_NODE_NAME, CLOUD_NODE_TOKEN, createCloudNodeClient, isCloudBaseUrl } from "../providers/claude-cloud/node";
import { cloudCredentialsProbe } from "../providers/claude-cloud/keychain-boot-probe";
import { cloudCredentialsProbeAsync } from "../providers/claude-cloud/keychain-status";
import { quietSkip } from "../lib/quiet-mode";
import { chatTakesTurns } from "../lib/wake-adoption";
import type { AfterRouters1 } from "./scope";
import { late } from "./late";

/**
 * The local memory window, exactly as the boot wires it (MACHINE-25): the machine
 * Topics runs on is measured, macOS through `vm_stat` and Linux through procfs and
 * its cgroup. Exported so the test holds THIS wiring, not a copy of it; the
 * platform and the readers are injectable only for that test.
 */
export function createLocalMemSignal(deps: {
  store?: MemSampleStore;
  platform?: NodeJS.Platform;
  runCommand?: (argv: string[]) => Promise<string | null>;
  read?: ReadText;
  now?: () => number;
} = {}): MemSignal {
  const platform = deps.platform ?? process.platform;
  return createMemSignal({
    probe: () => probeVm(deps.runCommand, platform, deps.read),
    measurable: localMemoryMeasurable(platform),
    ...(deps.store ? { store: deps.store } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
}

export function bootDispatchPrep(scope: AfterRouters1) {
  const { DISPATCH_WORKSPACE_DIR, activeStreams, broadcastToAll, claudeSessionTracker, ctx, db, dispatchExtraPaths, retirementConsequences, rootDir, topicsRouter, turnLedger } = scope;
  // The repository a delivery report is checked against: the agent's worktree
  // (a cited file may exist only on the delivery branch), else the repository
  // the topic worked in, else the board's project. Until 2026-09-04 every report
  // was checked against THIS checkout, so a dancerooms commit was "in no ref"
  // and a new file on a branch "not tracked". One resolver, handed to BOTH task
  // services: the dispatcher's and the router's, which is the one an agent's
  // update_task(status="review") actually reaches.
  const repoRootForCard = ({ projectId, assignedTopicId }: { taskId: string; projectId: string | undefined; assignedTopicId: string | null }): string | null => {
      try {
        if (assignedTopicId) {
          const row = ctx.db.prepare("SELECT worktree_id, project_path FROM topics WHERE id = ?").get(assignedTopicId) as { worktree_id?: string | null; project_path?: string | null } | undefined;
          const wt = row?.worktree_id ? ctx.worktreeStore.get(row.worktree_id) : null;
          if (wt?.absPath && existsSync(wt.absPath)) return wt.absPath;
          // The worktree may already be reaped (a land, a restart): the topic
          // still knows which repository it worked in.
          if (row?.project_path && existsSync(row.project_path)) return row.project_path;
        }
      } catch { /* fall through to the project */ }
      if (!projectId) return null;
      try {
        const c = resolveProjectPath(projectId, buildProjectCandidates({ projectStore: ctx.projectStore, workspaceDir: DISPATCH_WORKSPACE_DIR, extraPaths: dispatchExtraPaths }));
        return c?.path && existsSync(c.path) ? c.path : null;
      } catch { return null; }
    };

  const listKnownDeliveryRepoRoots = (): string[] => {
    const roots = new Set<string>();
    try {
      for (const candidate of buildProjectCandidates({
        projectStore: ctx.projectStore,
        workspaceDir: DISPATCH_WORKSPACE_DIR,
        extraPaths: dispatchExtraPaths,
      })) {
        if (existsSync(candidate.path)) roots.add(candidate.path);
      }
    } catch { /* best-effort source */ }
    try {
      for (const project of ctx.projectStore.list({ archived: true })) {
        if (project.path && existsSync(project.path)) roots.add(project.path);
      }
    } catch { /* best-effort source */ }
    try {
      for (const worktree of ctx.worktreeStore.list()) {
        if (worktree.absPath && existsSync(worktree.absPath)) roots.add(worktree.absPath);
      }
    } catch { /* best-effort source */ }
    return [...roots];
  };

  const dispatcherSvc = createTaskService(ctx.db, {
    writeDeliverySheet: makeSheetWriter(ctx.APP_DATA_DIR),
    repoRootFor: repoRootForCard,
    branchAheadOf: branchAheadOfMain,
    listRepoRoots: listKnownDeliveryRepoRoots,
    onLateDeliveryNote: (taskId, projectId) => {
      const noted = dispatcherSvc.get(taskId, { projectId })?.task;
      if (noted) ctx.broadcastToAll({ type: "task:updated", projectId, task: noted });
    },
  });

  // Cards born from a channel chat follow that chat's turns (97e3951f).
  configureChannelOriginCards(ctx.db, dispatcherSvc);

  const registryAgents = () => readAgents(registryHome(), (p) => p.replace(/^~(?=\/|$)/, homedir()));
  const scheduleNow = () => late.scheduledCardTestNow ?? new Date();
  const scheduledCards = createScheduledCardsService(ctx.db, scheduleNow);
  // The command action closes runs through the engine, which is built with the action: the door is read at call time.
  const engineDoor = { closeIfOpen: (...args: Parameters<ReturnType<typeof createScheduleEngine>["closeIfOpen"]>) => scheduleEngine.closeIfOpen(...args) };
  let tickAfterCloseQueued = false;
  const queueTickAfterClose = () => {
    if (tickAfterCloseQueued) return;
    tickAfterCloseQueued = true;
    setTimeout(() => { tickAfterCloseQueued = false; tickScheduledCards(); }, 0).unref?.();
  };
  const jobRunner = createRegistryRunner();
  const commandAction = createCommandAction(ctx.db, engineDoor, {
    runner: jobRunner,
    projectPath: (projectId) => projectId ? projectPathOfAnyId(ctx.db, (storeId) => ctx.projectStore.get(storeId)?.path, projectId) ?? null : null,
    now: scheduleNow,
    // A job that was waiting on this run restarts right away (R9); never from inside the tick that closed it.
    onClosed: queueTickAfterClose,
  });
  // The agent action runs a turn of a real chat through the same route the process wakes use. A failure building it is logged and
  // leaves the executor out (an agent job then fails with «No executor», the rest of the engine runs): it must never crash-loop the boot.
  let agentAction: ReturnType<typeof createAgentAction> | null = null;
  try {
    agentAction = createAgentAction(ctx.db, engineDoor, {
      chat: createAgentChatDoor({
        db: ctx.db, route: topicsRouter,
        turnLive: (sessionKey) => activeStreams.has(sessionKey) || turnLedger.isOpen(sessionKey, { ignore: ["boot"] }),
        createChat: (input) => {
          const topic = buildAgentJobTopic({
            agents: registryAgents,
            projectPathOf: (projectId) => projectPathOfAnyId(ctx.db, (storeId) => ctx.projectStore.get(storeId)?.path, projectId),
            policyPin: (unsignedStart, projectPath) => agentChatPin(ctx.db, unsignedStart, projectPath),
            slugify: ctx.slugify, newId: () => crypto.randomUUID(), at: () => scheduleNow().toISOString(),
          }, input);
          ctx.saveSingleTopic(topic);
          broadcastToAll({ type: "topic:created", topic });
          return topic.sessionKey;
        },
        archiveChat: (sessionKey) => {
          const topic = ctx.getTopicBySessionKey(sessionKey);
          if (topic) retirementConsequences.archiveTopic(topic.id, "scheduled-job");
        },
      }),
      onClosed: queueTickAfterClose,
      now: scheduleNow,
      provider: () => getDefaultProviderName() ?? "claude-code",
    });
  } catch (error) {
    console.error("[schedule] the agent action could not be built, agent jobs are off:", error);
  }
  const scheduleDelivery = createScheduleDelivery(ctx.db, scheduleNow);
  // Incoming mail: a round of the server, only for mailboxes the person declared (change posta-per-gli-agenti, P2).
  const mailWaits = startMailWaits({
    db: ctx.db, svc: dispatcherSvc, now: scheduleNow,
    onCardRequeued: ({ taskId, projectId }) => {
      const requeued = dispatcherSvc.get(taskId)?.task;
      if (requeued && projectId) ctx.broadcastToAll({ type: "task:updated", projectId, task: requeued });
      if (projectId) late.taskDispatcher?.onEnterTodo(projectId, taskId);
    },
    wakeChat: () => late.mailWakeChat,
    chatOpen: (sessionKey) => chatTakesTurns(ctx.db, ctx.getTopicBySessionKey(sessionKey), sessionKey),
    onChanged: (waitId) => ctx.broadcastToAll({ type: "mail-wait:changed", waitId }),
  });
  late.mailWaits = mailWaits;
  // A chat that waits for a pull request event: the server polls GitHub, the chat gets one wake (card 162b9a37).
  const prWaits = createPrWaits({
    db: ctx.db, now: scheduleNow, read: ghPrReader(),
    wakeChat: async (target) => (late.mailWakeChat?.(target) ?? "retry"),
    chatOpen: (sessionKey) => chatTakesTurns(ctx.db, ctx.getTopicBySessionKey(sessionKey), sessionKey),
    // The chat shows «waiting» while a wait is open: its external waits are read again.
    onChanged: () => { noteExternalWaitChanged(); late.closeStates?.schedule(); },
    watched: () => late.closeStates?.watchedPullRequests() ?? [],
    onEnded: (repo, prNumber, state) => late.closeStates?.pullRequestEnded(repo, prNumber, state),
  });
  late.prWaits = prWaits;
  if (!quietSkip("pull request waits")) prWaits.start();
  // A chat that waits for a file, a process or a launchd job: same single wake, looked at on this machine (card e502d020).
  const localWaits = createLocalWaits({
    db: ctx.db, now: scheduleNow,
    wakeChat: async (target) => (late.mailWakeChat?.(target) ?? "retry"),
    chatOpen: (sessionKey) => chatTakesTurns(ctx.db, ctx.getTopicBySessionKey(sessionKey), sessionKey),
    onChanged: (waitId) => { ctx.broadcastToAll({ type: "local-wait:changed", waitId }); late.closeStates?.schedule(); },
  });
  late.localWaits = localWaits;
  if (!quietSkip("local waits")) localWaits.start();
  // The rules of a mailbox (P9): they look at what the round stored and never send; a card they open stays in the backlog.
  const mailRules = startMailRules({
    db: ctx.db, svc: dispatcherSvc, alert: scheduleDelivery.alert, now: scheduleNow, wakeChat: () => late.mailWakeChat,
    onCardCreated: (taskId, projectId) => {
      const created = dispatcherSvc.get(taskId)?.task;
      if (created) ctx.broadcastToAll({ type: "task:created", projectId, task: created });
    },
  });
  late.mailRules = mailRules;
  if (!quietSkip("mail inbox polling")) startMailInbox(ctx.db, scheduleDelivery.alert, scheduleNow, { onStored: (box, fresh) => { mailWaits.onStored(box, fresh); mailRules.onStored(box, fresh); }, nextWaitExpiry: mailWaits.nextExpiry, openWaits: mailWaits.openCount });
  const workflowAction = createWorkflowAction(ctx.db, { command: commandAction.executor, agent: agentAction?.executor, now: scheduleNow });
  // What waits for the person lights the bell under the job's own subject.
  const automationBell: AutomationBell = {
    waits: (jobId, waitId, words) => { openHold(jobSubject(jobId), "automation", { kind: "permission", id: waitId, text: words }); },
    clear: (jobId) => { closeHold(jobSubject(jobId), "automation"); },
    failed: (jobId, turnId, words) => { turnEnded(jobSubject(jobId), { turnId, outcome: "error", detail: words }); },
  };
  const syncBell = () => {
    try { syncAutomationAttention(ctx.db, automationBell, scheduleNow()); } catch (error) { console.warn("[schedule] bell sync failed:", error); }
  };
  const scheduleEngine = createScheduleEngine(ctx.db, {
    maxConcurrent: () => { const set = Number(process.env.TOPICS_SCHEDULE_MAX_COMMANDS); return Number.isInteger(set) && set > 0 ? set : DEFAULT_MAX_CONCURRENT; },
    executors: { card: createCardAction(ctx.db, dispatcherSvc), command: commandAction.executor, ...(agentAction ? { agent: agentAction.executor } : {}), workflow: workflowAction.executor }, now: scheduleNow,
    // Outcomes leave the app and failures are counted after every tick (R22 to R24); the sweep never throws into the tick.
    onTick: () => {
      void scheduleDelivery.delivery.sweep().catch((error) => console.warn("[schedule] delivery sweep failed:", error));
      // A run started or ended, a next run moved or passed: the chats a kept job comes back to read it again (BGVIS-11).
      noteExternalWaitChanged();
      syncBell();
    },
  });
  // The registry reports a scheduled command's end; the ones that ended while the server was down close now.
  jobRunner.onEnd((end) => commandAction.ended(end));
  const scheduledJobs = createJobsService(ctx.db, {
    engine: scheduleEngine, now: scheduleNow, workflow: workflowAction, onChanged: () => { noteExternalWaitChanged(); syncBell(); },
    agentJobMode: () => scheduleDelivery.settings().agentJobs,
    // R20: a job turned off or deleted archives its last chat.
    onTurnedOff: (job) => agentAction?.turnedOff(job),
    // A job made without the person's signature waits in pause: they are told on the bell, under the job's own subject (R26).
    onPausedByAgent: (job) => recordSubjectNotice({ subject: jobSubject(job.id), title: `The job "${job.name}" waits for you`, body: "It was created without your signature. It is paused until you turn it on.", dedupeKey: `agent-job:${job.id}`, lights: false }),
    onAgentLimit: (limit) => recordSubjectNotice({ subject: jobSubject("agent-jobs-limit"), title: `${limit} jobs started by agents are on: the limit`, body: "The next one an agent creates or switches on waits for you. Switch off the ones you do not need.", dedupeKey: `agent-jobs-limit:${new Date().toISOString().slice(0, 10)}`, lights: false }),
    projectPath: (projectId) => projectPathOfAnyId(ctx.db, (storeId) => ctx.projectStore.get(storeId)?.path, projectId) ?? null,
    knownChoices: { agents: () => registryAgents().map((a) => a.id) },
  });

  /** Announces the cards a tick created, the same way a person's new card is. */
  function announceTick(result: TickResult) {
    for (const taskId of result.created) {
      const task = dispatcherSvc.get(taskId)?.task;
      if (!task) continue;
      ctx.broadcastToAll({ type: "task:created", projectId: task.projectId, task });
      if (task.status === "todo") late.taskDispatcher.onEnterTodo(task.projectId, task.id);
    }
  }

  /**
   * «Rimanda a»: announces the cards `releaseWakingTasks` moved out of backlog
   * on its own, the same way a human dragging one into todo is announced.
   * Runs on the schedule engine's own 15 s beat (below) instead of a timer of
   * its own: one clock for every "comes back by itself" card, not two. This is
   * what retires `scripts/riprendi-rimandate` and its external cron.
   */
  function releaseWakingCards(): void {
    for (const task of releaseWakingTasks(ctx.db, dispatcherSvc, scheduleNow)) {
      ctx.broadcastToAll({ type: "task:updated", projectId: task.projectId, task });
      if (task.status === "todo") late.taskDispatcher.onEnterTodo(task.projectId, task.id);
    }
  }

  function tickScheduledCards(): TickResult {
    try { releaseWakingCards(); } catch (error) { console.warn("[wake-card] tick failed:", error); }
    try {
      const result = scheduleEngine.tick();
      announceTick(result);
      return result;
    } catch (error) { console.warn("[scheduled-jobs] tick failed:", error); }
    return { created: [], skipped: [], started: [] };
  }

  // A delivery note that was waiting on git when the previous process stopped
  // died with it: the deliveries of the last ten minutes that have none are
  // checked again, off the loop like the first time.
  try { dispatcherSvc.recheckRecentDeliveries(new Date(Date.now() - 10 * 60_000).toISOString()); } catch (err) {
    console.warn("[tasks] delivery notes not rechecked at boot:", err);
  }


  // Incremental, dedup-by-message-id usage accounting over Claude Code
  // transcripts (see transcript-usage.ts). One instance: it caches per-path
  // byte offsets so the dispatcher's 4s live ticker stays O(appended bytes).
  const transcriptUsageReader = createTranscriptUsageReader();


  // Lo stesso lettore, ma per una sessione DI TASK: somma le sessioni figlie che
  // il coordinatore ha lanciato, così `tasks.agent_tokens` porta il costo del
  // lavoro e non quello del solo coordinamento (vedi dispatch-usage.ts). Una
  // istanza sola: dentro c'è il ledger che tiene i token delle figlie gia' morte.
  const dispatchUsageReader = createDispatchUsageReader({
    db: ctx.db,
    read: (p) => transcriptUsageReader.read(p),
  });

  // The per-session consumption (load screen, Processes view, card drawer) reads the
  // same reader the dispatcher does, so a session's tokens are one number everywhere.
  setTranscriptUsageReader((sessionKey) => dispatchUsageReader.read(sessionKey));


  // Census of the Claude sessions Topics did NOT start (bare `claude` in a
  // terminal). The dispatcher guard below refuses to drop an agent into a
  // directory somebody is already working in. The tracker roster is the
  // ownership signal — anything it knows is ours, by definition.
  const externalSessions = createExternalSessionsService({
    knownSessionIds: () => claudeSessionTracker.listSessions().map((s) => s.claudeSessionId),
    candidatePaths: () =>
      buildProjectCandidates({
        projectStore: ctx.projectStore,
        workspaceDir: DISPATCH_WORKSPACE_DIR,
        extraPaths: dispatchExtraPaths,
      }).map((c) => c.path),
    projectIdFor: projectIdForPath,
  });


  /**
   * L'autonomia con cui nasce la chat di un agente DISPACCIATO dalla board.
   *
   * Scritta qui, esplicita, e non lasciata al default della colonna — che è la
   * trappola segnata nero su bianco in
   * `openspec/changes/autonomy-level-needs-permission-channel/proposal.md`: «i
   * topic dispatchati dalla board non possono chiedere niente a nessuno; se il
   * mapping si accende con il default di colonna, OGNI dispatch si blocca».
   *
   * Da oggi il canale di permesso esiste, quindi una modalità che chiede non nega
   * più in silenzio: apre un pannello in chat e aspetta. Ottimo per una chat che
   * hai davanti — inservibile per un agente di board, la cui chat nasce chiusa
   * (`background: true`) e che nessuno sta guardando: il pannello resterebbe a
   * schermo in una conversazione mai aperta e il task fermo senza un motivo
   * leggibile sulla board.
   *
   * `yolo` e non `auto-apply`, cioè `bypassPermissions`: un agente di board lavora
   * dentro un worktree isolato e il suo mestiere è ESEGUIRE (protocollo di
   * consegna, CLAUDE.md). Non è un allargamento mascherato: è la stessa cosa che
   * faceva finora — con la differenza che finora funzionava per SBAGLIO, perché a
   * tenere vivi i suoi tool MCP era una riga in un `.claude/settings.local.json`
   * gitignorato del repo, e nelle chat fuori da quel repo gli stessi strumenti
   * morivano muti.
   */
  // Il tier di nascita di un agente dispacciato ha UNA fonte sola, ed è dentro
  // `createDetachedTopic` (DETACHED_TOPIC_AUTONOMY): lì vale anche per un
  // chiamante che se ne dimentichi. Qui resta l'alias storico, non un secondo
  // valore che può divergere da quello.
  const DISPATCH_AUTONOMY = DETACHED_TOPIC_AUTONOMY;


  /**
   * Turni in volo adesso, per chi deve leggerli DENTRO le dipendenze del
   * dispatcher (che a quel punto non esiste ancora). Zero finché non esiste: un
   * conteggio assente vale «nessuno», mai un'eccezione dentro un tick.
   */
  const turniInVolo = (): number => {
    try { return late.taskDispatcher.busyCount(); } catch { return 0; }
  };


  /**
   * Il lavoro consegnato da una card è già dentro main?
   *
   * Si guarda per CONTENUTO (`commitStatusFromRepo` + `classifyLanding`, gli stessi
   * dell'audit degli atterraggi) e non per sola discendenza, perché il land RICOPIA
   * i commit della card (`cherry-pick -C <sha>`) invece di fonderli: dopo un land
   * riuscito il commit di consegna NON è antenato di main, e una risposta basata
   * sull'ancestry direbbe «non atterrato» sul caso normale.
   *
   * `unverifiable` esce `null`, che non è `false`: non aver potuto guardare non è
   * una prova di fallimento, e i due chiamanti ne fanno usi che non perdonano la
   * confusione — uno scioglie un worktree, l'altro CHIUDE una card.
   *
   * Una funzione sola perché le due risposte non possono divergere: se l'audit
   * dice «atterrato» e il dispatcher dice «no», il dispatcher rimanda un agente su
   * lavoro che la board mostra come finito.
   */
  async function deliveryIsOnMain(repoPath: string, commit: string): Promise<boolean | null> {
    const state = classifyLanding(await commitStatusFromRepo(repoPath, commit));
    return state === "unverifiable" ? null : state === "landed";
  }

  /**
   * Is this card's delivery parked on our pre-review checks with NOTHING of ours
   * running for it?
   *
   * Two registries answer it, and neither is the card's own row: the checks gate
   * knows a run is live (running, queued behind another card's lane, or off-lane
   * on the pull request CI), and the governor's registry knows whether a command
   * of that run has actually been spawned. Live run + no spawned command = the
   * round is WAITING - memory floor, release spacing, sustained swap, the gate's
   * queue, the CI poll - and the restart gate may cut it (`cardTurnsHoldingReload`).
   *
   * `checks_state` is deliberately NOT read here, unlike `isChecksHold`: the row
   * says "running" for the whole round, command included, and a stale row after a
   * crash would tell the gate to cut a card that is grinding a test suite.
   */
  function deliveryOnlyWaitsOnChecks(taskId: string): boolean {
    if (!late.checksGateIsRunning?.(taskId)) return false;
    return !freezableRuns().some((run) => run.taskId === taskId);
  }


  /** The live registry answers, not the row: see `services/checks-lights.ts`. */
  function isChecksHold(sessionKey: string): boolean {
    return isChecksHoldOf(db, late.checksGateIsRunning, sessionKey);
  }


  /**
   * Il manager e lo store, vestiti come li chiede `worktree-for-agent.ts`. Un
   * solo posto in cui questo cablaggio esiste, cosi' la nascita del worktree di
   * una card e quella di un sotto-agente isolato non possono divergere; l'unica
   * differenza e' l'etichetta con cui il ripiego su HEAD si annuncia nei log.
   */
  function agentWorktreeDeps(label: string): AgentWorktreeDeps {
    return {
      projectPath: (projectStoreId) => ctx.projectStore.get(projectStoreId)?.path,
      create: (input) => ctx.worktreeManager.create(input),
      awaitMaterialisation: (id, timeoutMs) => ctx.worktreeManager.awaitMaterialisation(id, timeoutMs),
      warn: (reason) => console.warn(`[${label}] ${reason}`),
    };
  }


  const taskAttemptStore = createTaskAttemptStore(ctx.db);


  /**
   * The two halves of the remote lane (KANBAN-76), built once.
   *
   * `nodeClient` is the same one the pairing routes use, with the real fetch and
   * the wall clock. `nodeBranchPlanter` is the only thing here that runs git: it
   * turns a node's bundle into a local branch, and it answers the ORIGIN of a
   * project, which is how the node recognises the repository (its own project
   * id is a hash of a path that does not exist on this machine).
   */
  const nodeClient = createNodeClient({
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    version: SERVER_VERSION,
    hostname: osHostname(),
  });

  // A card carries its BOARD id, the store wants the UUID: resolve either.
  const projectPathForNode = (projectId: string) =>
    projectPathOfAnyId(ctx.db, (storeId) => ctx.projectStore.get(storeId)?.path, projectId);

  const nodeBranchPlanter = createNodeBranchPlanter({
    repoPathOf: projectPathForNode,
  });

  /**
   * The Claude cloud as a node (KANBAN-76 lane): a card on the «Cloud Claude» machine runs in a
   * Claude Code cloud session, and this server only polls it. The machine row exists only where
   * Claude Code's credentials do, so the picker never offers a cloud nobody can reach.
   */
  // Every vdm account that can open cloud sessions, in priority order, each with its quota.
  // Dedicated login folders, or TOPICS_CLAUDE_CLOUD_ROTATION=0, keep the single-login path
  // (TOPICS_CLAUDE_CLOUD_ACCOUNT then still names it); with no vdm account the order is empty and that path runs too.
  const cloudQuota = cachedQuotaReader(switcherAccountQuota);
  const cloudRotation = process.env.TOPICS_CLAUDE_CLOUD_ROTATION !== "0" && cloudConfigDirs().length === 0 && cloudApiIsReal() && !quietSkip("Claude cloud account rotation")
    ? createCloudAccountRotation({ accounts: () => listSwitcherCloudAccounts(), quotaOf: cloudQuota, refreshQuota: cloudQuota.refresh, readingOf: (a) => claudeReadingOf(a), onBlock: resetCloudPaceCache })
    : undefined;
  // The Mac bridge, OFF unless TOPICS_MAC_BRIDGE=1: what a cloud card may take from this Mac.
  const macBridge = createMacBridgeWiring({
    stateDir: ctx.STATE_DIR,
    cardStatus: (taskId) => dispatcherSvc.get(taskId)?.task.status ?? null,
    threadNote: (taskId, content) => {
      try { dispatcherSvc.addComment({ taskId, author: "system", kind: "service", content }); } catch { /* the read stands without its line */ }
    },
    repoPathOfTask: (taskId) => {
      const projectId = dispatcherSvc.get(taskId)?.task.projectId;
      return projectId ? projectPathForNode(projectId) ?? null : null;
    },
  });
  const cloudNode = createCloudNodeClient({
    bridge: macBridge?.cloud,
    rotation: cloudRotation,
    chooseAccounts: (taskId, accounts, loadOf) => {
      resetCloudPaceCache(); // a session is about to start: the brake must look again
      const task = dispatcherSvc.get(taskId)?.task;
      const seats = cloudSeats(cloudRotation?.rows(() => 0) ?? [], loadOf).filter((s) => accounts.includes(s.name));
      return cloudLaunchAccounts(currentCloudPace(), seats, task?.priority, task ? isClientFolder(projectPathForNode(task.projectId)) : false);
    },
    // The words of the brake for a normal card, over what this launch has just learned.
    waitReason: (slug) => {
      resetCloudPaceCache();
      return cloudPaceHoldReason(null, Date.now(), false, slug);
    },
    api: new CloudApi(credentialsFor(process.env.TOPICS_CLAUDE_CLOUD_ACCOUNT || undefined)),
    repoPathOfTask: (taskId) => {
      const projectId = dispatcherSvc.get(taskId)?.task.projectId;
      return projectId ? projectPathForNode(projectId) ?? null : null;
    },
    statePath: instanceEntryPath(CLAUDE_CLOUD_RUNS, { stateDir: ctx.STATE_DIR }),
    // One notice per cause, in the system notices where the other configuration alerts go.
    notify: (n) => recordSystemNotice({ key: "claude-cloud", cycle: n.key, title: n.title, body: n.body }),
  });

  // ONE road to a node for everything that talks to one: the card lane below and
  // the sub-agent routes (`ctx.remoteNode`). The «Cloud Claude» machine answers on
  // the sessions API with its own token, never on a paired Topics with a token file.
  const remoteNodeRoad = {
    readRun: (input: Parameters<typeof nodeClient.readRun>[0]) => isCloudBaseUrl(input.baseUrl) ? cloudNode.readRun(input) : nodeClient.readRun(input),
    cancelRun: (input: Parameters<typeof nodeClient.cancelRun>[0]) => isCloudBaseUrl(input.baseUrl) ? cloudNode.cancelRun(input) : nodeClient.cancelRun(input),
    // A child never picks the cloud machine as a seat (`childNodeCandidates`,
    // `routes/terminal.ts`): it has no card to mirror a cloud session onto. Both
    // stay on the paired-node client only, same door a card's `createRun` uses.
    createRun: (input: Parameters<typeof nodeClient.createRun>[0]) => nodeClient.createRun(input),
    fetchBundle: (input: Parameters<typeof nodeClient.fetchBundle>[0]) => nodeClient.fetchBundle(input),
    codingModels: (input: Parameters<typeof nodeClient.codingModels>[0]) => nodeClient.codingModels(input),
    baseUrlOf: (machineId: string) => ctx.machineStore.get(machineId)?.baseUrl ?? null,
    tokenOf: (machineId: string) => isCloudBaseUrl(ctx.machineStore.get(machineId)?.baseUrl)
      ? CLOUD_NODE_TOKEN
      : readNodeToken(ctx.STATE_DIR, machineId),
  };

  ctx.remoteNode = remoteNodeRoad;
  setCloudPaceMemory(instanceEntryPath(CLAUDE_CLOUD_PACE, { stateDir: ctx.STATE_DIR }));
  setCloudPaceSeats((slug) => cloudSeats(cloudRotation?.rows(() => 0) ?? [], cloudNode.loadOf, (name) => (slug ? cloudNode.repoRefusedUntil(name, slug) : null)));

  // Quiet mode: no cloud machine row, so the heartbeat never probes the cloud environment.
  // Re-read at every heartbeat while it is off: a login Keychain not yet available at boot must not switch the cloud off until the next restart.
  const cloudGate = createCloudGate({ read: cloudCredentialsProbe, readAsync: () => cloudCredentialsProbeAsync(), quiet: () => quietSkip("Claude cloud node") });
  const cloudEnabled = cloudGate.enabled;

  // What the tray reads on the cloud row: live sessions and, when it is off, why.
  setCloudCapacityReader(() => {
    const seats = pacedSlots(cloudNode.slots.slots(), cloudNode.slots.snapshot().reason, currentCloudSessionLimit());
    return {
      liveSessions: cloudNode.liveCount(),
      accounts: cloudRotation?.rows((a) => cloudNode.liveCountOf(a)) ?? null,
      quotaLeft: cloudQuotaLeft(),
      measuredSlots: seats.slots,
      slotsReason: seats.reason,
      pace: (currentCloudPace()?.accounts ?? []).map(({ account, usedPct, ratePerHour, allowedPerHour, resetsAtMs, over }) => ({ account, usedPct, ratePerHour, allowedPerHour, resetsAtMs, over })),
      offReason: cloudOffReason({
        enabled: cloudEnabled(),
        switchedOff: process.env.TOPICS_CLAUDE_CLOUD === "0",
        configDirs: cloudConfigDirs().length,
        env: cloudNode.environmentReady(),
        switcherAccounts: cloudConfigDirs().length > 0 ? listSwitcherCloudAccounts().length : 0,
      }),
    };
  });

  const ensureCloudRow = () => {
    // Un nodo accoppiato che si chiama proprio «claude-cloud» resta suo: non gli si riscrive l'indirizzo.
    const existing = ctx.machineStore.getByHostname(CLOUD_NODE_HOST);
    if (!existing || isCloudBaseUrl(existing.baseUrl)) {
      try { ctx.machineStore.upsertNode({ hostname: CLOUD_NODE_HOST, name: existing?.name ?? CLOUD_NODE_NAME, baseUrl: CLOUD_NODE_BASE_URL }); }
      catch (err) { console.warn("[claude-cloud] riga della macchina cloud non scritta", err); }
    }
  };
  cloudGate.onEnabled(ensureCloudRow);
  if (cloudEnabled()) ensureCloudRow();


  /**
   * THE MEMORY SIGNAL, one probe with a 2-minute history for every memory reader:
   * the admission floor, the budget axis, the checks waiter and the swap brake
   * (`server/services/mem-signal.ts`). Sampled at boot and on the dispatch beat.
   */
  /**
   * THE LEDGER OF THE SWAP FREEZER, and the first thing it does: continue every
   * tree the previous server left STOPped.
   *
   * A SIGKILL (a `kickstart -k`, a crash, the machine giving up on us) takes away
   * the only process that could send SIGCONT. The pids are on disk because they
   * were written there BEFORE their SIGSTOP, so this runs before the memory signal
   * starts and before anything can freeze again.
   */
  const swapFreezeLedger = createSwapFreezeLedger(
    fileLedgerIo(runtimeStatePath(resolveStateDir(process.cwd()), "swap-freeze.json"), (line) => console.warn(line)),
  );

  void thawLedgerAtBoot({
    ledger: swapFreezeLedger,
    lstartOf: readStartTimes,
    signal: (pid, sig) => { process.kill(pid, sig); },
    unslow: (pid) => { void setBackgroundTree(pid, false); },
    log: (line) => console.warn(line),
  }).catch((err) => console.warn("[freeze] boot thaw failed:", err));


  /**
   * The 2-minute window is PARKED ON DISK between restarts (`fileMemSampleStore`).
   * With `TOPICS_SERVER_WATCH=1` this server restarts on every save under
   * `server/`, and a window born empty holds every admission and every resume for
   * 120 s on a machine that may be completely free: 28 windows zeroed over 44
   * restarts in 25.7 h of 16-17/09/2026, about 56 minutes a day of stopped queue.
   */
  const memSignal = createLocalMemSignal({
    store: fileMemSampleStore(runtimeStatePath(resolveStateDir(process.cwd()), "mem-samples.json")),
  });

  const dispatchMemoryHistory = createDispatchMemoryHistory();

  function recordDispatchMemoryHistory(): void {
    const sample = memSignal.samples().at(-1);
    if (sample?.availGB != null) {
      let running: number | undefined;
      try { running = late.taskDispatcher.busyCount(); } catch { /* the dispatcher is built after the first sample */ }
      dispatchMemoryHistory.record(sample.at, sample.availGB, running);
    }
  }

  // Created here, before the listener opens: the socket open handler sends its
  // frame, and the port starts accepting during the boot's first await.
  const memoryPressureSignal = createMemoryPressureSignal(
    (frame) => broadcastToAll(frame),
    memSignal.swap().sustained,
  );

  void memSignal.sample().then(recordDispatchMemoryHistory);

  // The capacity reading takes its memory from this sample instead of a
  // synchronous `vm_stat` per request; the sync probe stays only as the fallback
  // when no fresh sample exists (see `setAvailableMemReader`).
  setAvailableMemReader(() => memSignal.latestAvailGB() ?? availableMemGB());

  // La passata di parcheggio dei terminali stringe la soglia quando la macchina e'
  // al soffitto. `sustained` e' gia' la misura di «lo swap morde davvero» (due
  // porte, tarate sul log vero: vedi mem-signal.ts), quindi non se ne inventa una
  // seconda qui. Iniettato con un setter perche' questo segnale nasce dopo il
  // router; senza, la passata usa la soglia normale come sempre.
  setTerminalMemPressure(() => ({ atCeiling: memSignal.swap().sustained }));

  // The sub-agent door asks the dispatcher's own gate, priced for a child, when the board runs "by resources".
  setChildAdmissionPreview(() => late.taskDispatcher.childAdmissionPreview?.() ?? null);


  /**
   * CHI tiene la memoria quando non e' Topics: un solo `/bin/ps` al minuto, sul
   * battito che stampa gia' `[memsig]`. I marcatori sono le radici da cui nasce
   * tutto il nostro: il checkout, le worktree degli agenti e i DUE bundle di
   * `OUR_APP_MARKERS` (il guscio e il programma del LaunchAgent, che del server e'
   * antenato e non discendente). Tutto il resto e' di qualcun altro, e va detto a
   * chi guarda la coda ferma.
   */
  const memoryOwners = createMemoryOwnersReader({
    selfPid: process.pid,
    ourMarkers: () => {
      const marks = [rootDir, ...OUR_APP_MARKERS];
      try { marks.push(ctx.worktreeManager.worktreesDir()); } catch { /* not mounted yet */ }
      return marks;
    },
  });


  const dispatchMemoryInputs = createDispatchMemoryInputs({
    heldMemory: () => memSignal.held(),
    runtime: resolveAgentRuntime,
    memoryReading: () => {
      const sample = memSignal.samples().at(-1);
      return { freeGB: sample?.availGB ?? null, at: sample?.at ?? null };
    },
    memoryHistory: () => dispatchMemoryHistory.read(),
    memoryOwners: () => memoryOwners.latest(),
  });


  // Opt-in auto-merge on approve (board setting `dispatchAutoMerge`). Resolves a
  // task → its dispatch topic → worktree → project's main checkout, then merges the
  // branch there. Only `branch`-mode worktrees on a ready project have something to
  // land; everything else resolves to null (skip). Default branch is `main`.
  // The card's worktree here, or none: the rule (and why a node card's old local
  // attempt is not its round) is in `services/task-worktree.ts`. The local id is
  // read once: `upsertLocal` also writes the heartbeat, and this runs per card.
  let localMachineId: string | null = null;
  const worktreeOfTask = createWorktreeOfTask({
    task: (taskId) => dispatcherSvc.get(taskId)?.task,
    topicWorktreeId: (topicId) => ctx.getTopicById(topicId)?.worktreeId,
    worktree: (worktreeId) => ctx.worktreeStore.get(worktreeId),
    lastAttemptWorktreeId: (taskId) => (ctx.db.prepare(
      `SELECT worktree_id FROM task_attempts
      WHERE task_id = ? AND worktree_id IS NOT NULL
      ORDER BY idx DESC LIMIT 1`,
    ).get(taskId) as { worktree_id: string } | undefined)?.worktree_id,
    localMachineId: () => (localMachineId ??= ctx.machineStore.upsertLocal().id),
  });

  // ── La potatura dei worktree: il cablaggio ─────────────────────────────────
  // Built in this stage, ahead of `taskAutoMerge`, the preview manager and the dispatcher:
  // whatever it needs from them it reads through `late` inside a closure, so it is resolved
  // at call time. The three callers sit higher up and read it inside a closure too, which is
  // the property a `function` declared at the bottom of the file used to give through
  // hoisting, obtained without depending on evaluation order.
  const worktreeGc = createWorktreeGcRunner({
    db: ctx.db,
    reportDir: sweepReportDir(),
    trash: folderTrash(ctx.db),
    landPending: (taskId) => ["queued", "running"].includes(landingQueue.status(taskId)?.phase ?? ""),
    // The e2e server never tells, so it never gets past the first round.
    announce: process.env.TOPICS_E2E === "1" ? undefined
      : (paths) => announceCleanup(paths, { dir: sweepReportDir(), language: getAppSettings().outputLanguage, trash: usesSystemTrash() ? "system" : "topics", notify: recordSystemNotice }),
    worktreeStore: ctx.worktreeStore,
    worktreeManager: ctx.worktreeManager,
    projectStore: ctx.projectStore,
    // The roots are named HERE, by the server: current, default, and the past ones its rows prove.
    roots: () => ownedWorktreeRoots(ctx.worktreeStore.list(), new Set(ctx.projectStore.list().map((p) => p.slug))),
    // Claude Code, Codex or jcode started from a terminal in a folder hold it like a session of ours,
    // inside the worktree root too: `activeAt` would call those Topics' own and skip them.
    externalActiveAt: (absPath) => externalSessions.activeInside(absPath).length > 0,
    getTopicBySessionKey: (sessionKey) => ctx.getTopicBySessionKey(sessionKey),
    resolveTopicCwd: (topic) => ctx.resolveTopicCwd(topic),
    svc: dispatcherSvc,
    // La potatura scrive sulle card da un timer: senza questo filo la board
    // resterebbe ferma sulla versione di prima fino a un ricaricamento.
    broadcast: (msg) => ctx.broadcastToAll(msg as Parameters<typeof ctx.broadcastToAll>[0]),
    isInFlight: (taskId) => late.taskDispatcher.isInFlight(taskId),
    worktreeOfTask: (taskId) => worktreeOfTask(taskId),
    deliveryIsOnMain: (repoPath, commit) => deliveryIsOnMain(repoPath, commit),
    previewList: () => late.previewManager?.list() ?? [],
    previewTeardown: (taskId) => late.previewManager?.teardown(taskId) ?? Promise.resolve(),
    // PUNTO 3 (task e3240a22): lista degli script vivi per rimandare lo slim.
    listOwnedScripts: () => listOwnedScripts(),
    // WORKTREE-14: chi sta DENTRO una cartella, che e' l'unica cosa che tiene in
    // piedi il worktree di un sotto-agente isolato (nessun task lo protegge).
    liveCwds: () => liveTerminalCwds(),
    // A chat topic bound to the worktree: mid-turn, or a message in the last 10 minutes.
    chatActive: (sessionKey) => {
      if (activeStreams.has(sessionKey)) return true;
      const row = ctx.db.query("SELECT timestamp, streamed_at FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1")
        .get(sessionKey) as { timestamp?: string | null; streamed_at?: string | null } | null;
      const times = [row?.timestamp, row?.streamed_at].map((v) => Date.parse(v ?? "")).filter(Number.isFinite);
      return times.length > 0 && Date.now() - Math.max(...times) < 10 * 60_000;
    },
  });


  // A worktree created over its project's cap triggers a cap pass at once (slim, then
  // reap the oldest the contract admits) instead of waiting for the 30-minute timer.
  ctx.worktreeGcDeps.afterCreate = (projectId) => { void worktreeGc.enforceCap(projectId); };

  // Owned here so the quiescence wait can see lands still queued or running.
  const landingQueue = createLandingQueue({ log: (m) => console.warn(m) });

  return { DISPATCH_AUTONOMY, agentWorktreeDeps, cloudEnabled, cloudGate, cloudNode, macBridge, deliveryIsOnMain, deliveryOnlyWaitsOnChecks, dispatchMemoryInputs, dispatchUsageReader, dispatcherSvc, externalSessions, isChecksHold, landingQueue, listKnownDeliveryRepoRoots, memSignal, memoryOwners, memoryPressureSignal, nodeBranchPlanter, nodeClient, projectPathForNode, recordDispatchMemoryHistory, remoteNodeRoad, announceTick, releaseWakingCards, repoRootForCard, scheduleDelivery, scheduleEngine, scheduledCards, scheduledJobs, swapFreezeLedger, taskAttemptStore, tickScheduledCards, turniInVolo, worktreeGc, worktreeOfTask };
}
