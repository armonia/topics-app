/**
 * The first batch of API routers (topics, files, browser, terminal, auth, billing, ...) and the guest/identity wiring they share.
 */
import { topicSheetUrl } from "../services/topic-browser-teardown";
import { backgroundShellLink, createBackgroundPages, setBackgroundPages } from "../browser-background-host";
import { nativeDelegateRegistry } from "../browser-native-delegate";
import { findTaskTabOwner } from "../services/task-tab-persist";
import { resolveContextTopic } from "./resolve-context-topic";
import { filingChatOf } from "../routes/browser-open-pane-flow";
import { rootSessionKeyOf } from "../lib/subagent-store";
import { join } from "path";
import { instanceEntryPath, WAITING_ITEMS } from "../lib/instance-files";
import { announceTurnEnded, onTurnEnded } from "../lib/turn-ended";
import { cutTurnResumable, riprendiTurniInterrotti } from "../lib/ripresa-boot";
import { createResumeSweepClock, registerResumeNudge } from "../lib/resume-sweep-clock";
import type { WSData } from "../types";
import { createTopicsRouter, purgeTopicFromUiState, reopenDepsFor } from "../routes/topics";
import { createOrchestratorSessionsRouter } from "../routes/orchestrator-sessions";
import { archiveTopicFully, reopenTopicFully } from "../services/archive-topic";
import { closeAskedTurn } from "../lib/close-asked-turn";
import { clearRetirement, recordRetirement, type ReconcileDeps } from "../services/retirement";
import { announceChatArchived } from "../services/card-close";
import { isGlobalOrchestratorTopic } from "../services/global-orchestrator-session";
import { tabCloseArchives } from "../lib/tab-close-policy";
import { parkTopicSession } from "../lib/session-parking";
import { buildStreamCatchupFrame } from "../lib/stream-catchup-frame";
import { flushTurnBody } from "../lib/turn-body-flush";
import { createVoiceRouter } from "../routes/voice";
import { createMediaRouter } from "../routes/media";
import { createDiskSpaceRouter } from "../routes/disk-space";
import { spaceEntries } from "../lib/disk-space-entries";
import { rustCheckouts } from "../services/disk-space-rust-checkouts";
import { createDiskSpaceService, diskUsage } from "../services/disk-space-service";
import { catalogClosed, catalogRoots, catalogSkipped } from "../lib/disk-map-catalog";
import { diskRoundRunner, weighOnce } from "../lib/disk-scanner";
import { createDiskMapService } from "../services/disk-map-service";
import { createDiskMapPeers } from "../services/disk-map-peers";
import { diskWriterOf, knownDiskRoots } from "../services/disk-map-known";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { readNodeToken } from "../services/node-client";
import { tempHygieneFolders } from "../services/temp-hygiene-service";
import { sharedMachineHeat } from "../services/machine-heat";
import { resolveWorktreeDiskFloorGb } from "../services/app-settings";
import { createBranchesRouter } from "../routes/branches";
import { createFilesRouter } from "../routes/files";
import { createHomeFilesRouter } from "../routes/home-files";
import { createBrowserRouter } from "../routes/browser";
import { createCronRouter } from "../routes/cron";
import { createContextRouter } from "../routes/context";
import { createUsageRouter } from "../routes/usage";
import { createHubRouter, upstreamBase, HUB_DEFAULT_URL } from "../routes/hub";
import { createHubLive } from "../lib/hub-live";
import { configureHubProjectBudget } from "../usage/hub-project-budget";
import { isThisServerPrimary } from "../lib/primary-role";
import { createWaitingStore } from "../attention/waiting-items";
import { collectNeedsYou, type NeedsYouCard } from "../attention/needs-you";
import { badgeCount } from "../attention/dock-badge";
import { ageFinishedSubjects, listAttentionSnapshots, setBadgeSource, setClosed } from "../attention/store";
import { listChatQuestions } from "../services/open-questions";
import { createNeedsYouRouter } from "../routes/needs-you";
import type { NeedsYouRow } from "../../shared/needs-you";
import { resolveDockCount, resolveFinishedSeenAfterHours, resolveFinishedSessionPhrases } from "../services/attention-settings";
import { turnInLine } from "../services/turn-ceiling";
import { finishedSessionKeys, hasOpenTodos, sessionIsLive, sessionsWithUnsavedWork, sweepFinishedSessions } from "../services/finished-session-archive";
import { createChatRequestAudit } from "../services/request-audit";
import { newSenseNonce, runSense, senseModelFor } from "../services/scheduled-review-sense";
import { runGit } from "../lib/run-git";
import { createTerminalRouter, setTerminalBrowserCloser, retireTerminalSession } from "../routes/terminal";
import { createStatusRouter } from "../routes/status";
import { createMemoryRouter } from "../routes/memory";
import { createMcpRouter } from "../routes/mcp";
import { createSessionEnvironmentRouter } from "../routes/session-environment";
import { createCheckpointsRouter } from "../routes/checkpoints";
import { createGoalsRouter } from "../routes/goals";
import { createCloseStateRouter } from "../routes/close-state";
import { startCloseStates } from "../close-state/service";
import { noteExternalWaitChanged } from "../attention/external-waits";
import { getAttention } from "../attention/store";
import { isExternalWaitKind } from "../../shared/attention";
import { cardWaitsOnPerson } from "../../shared/review-place-field";
import { createTaskService } from "../services/tasks";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import { createPlanRouter } from "../routes/plan";
import { startPlanForecast } from "./plan-forecast";
import { createContextPreviewRouter } from "../routes/context-preview";
import { listOwnedScripts, commandWakeState, createProcessesRouter, stopCommandWakesOf, stopQuietCommandsOf } from "../routes/processes";
import { ensureChatPreview, stopTopicPreview, stopTopicProcessesAndPreview } from "./chat-preview";
import { killProcessTree } from "../lib/process-tree";
import { buildProjectCandidates, isSelectableProjectDir } from "../services/project-path-resolver";
import { homedir } from "os";
import { createWebrtcBridge } from "../webrtc-bridge";
import { countSharedViewers, hasAttachedPane } from "../browser-viewer-count";
import { createDashboardRouter } from "../routes/dashboard";
import { createAuthRouter } from "../routes/auth";
import { refreshSocketPrincipal, socketMayReceiveFrame, socketMayReadTopic } from "../lib/socket-principals";
import { leggiInstallationId } from "../services/relay-config";
import { creaServizioLicenza } from "../lib/licenza";
import { createLicenseRouter } from "../routes/license";
import { createBillingRouter } from "../routes/billing";
import { createAccountRouter } from "../routes/account";
import { createPeopleRouter } from "../routes/people";
import { getDefaultProviderName, tryGetProvider } from "../providers";
import { sessionBackgroundState, sessionHasBackgroundWork } from "../providers/background-probes";
import { runningScripts } from "../routes/processes-state";
import { subagentWakeState } from "../lib/subagent-runtime";
import { configureNativeSubagents } from "../lib/native-subagents";
import { wireTurnCeiling } from "./turn-ceiling-wiring";
import { defaultLifecycleHooks } from "../services/lifecycle-hooks";
import { topicSubject } from "../../shared/attention";
import type { Complete } from "../services/voice-call/brain";
import { revokeRemoteDelegatedCapability } from "../routes/machines";
import { quietSkip } from "../lib/quiet-mode";
import type { AfterTracker } from "./scope";
import { late } from "./late";

export function bootRoutersFirst(scope: AfterTracker) {
  const { activeStreams, broadcastToAll, browserService, browserWsClients, claudeSessionTracker, ctx, domHosts, getMessageById, turnLedger, wsClients } = scope;
  // Shared-session WebRTC transport broker (spawns the Rust sidecar lazily on first
  // offer; no-op when its binary is missing → clients fall back to the JPEG stream).
  const webrtcBridge = createWebrtcBridge();


  // Create route handlers
  // "Is a pane attached to this contextId?" An open `/ws/browser/<ctx>` socket
  // is the closest the server gets to "the pane is mounted": the headless
  // context exists without any pane. A native pane's executor socket counts only
  // once it registered, because `open-pane` navigates right after this answers
  // yes (browser-viewer-count.ts, `hasAttachedPane`). `open-pane` also uses it to
  // arm the `browser:force-open` fallback and to answer `visible` truthfully.
  const paneAttachedTo = (contextId: string): boolean => hasAttachedPane(browserWsClients.get(contextId));

  // Before any route can start a turn: self-started turns wait their place on the machine.
  wireTurnCeiling({ activeStreams, turnLedger, broadcast: (frame) => broadcastToAll(frame), db: ctx.db });

  const topicsRouter = createTopicsRouter(ctx, browserService, paneAttachedTo, {
    hooks: defaultLifecycleHooks(),
    exposeGoalLoop: (l) => { late.goalLoop = l; },
    exposeAnswerRelay: (r) => { late.answerRelay = r; },
    stopTopicProcesses: stopTopicProcessesAndPreview,
    ensureChatPreview,
  });

  // A card tab or a chat no window is showing gets a native page from the desktop
  // app of this Mac instead of the headless Chromium (browser-background-host.ts).
  const chatOfContext = (contextId: string) => resolveContextTopic(
    { db: ctx.db, getTopicById: ctx.getTopicById, getTopicBySessionKey: ctx.getTopicBySessionKey }, contextId);
  // A sub-agent's page goes to its parent's window (`filingChatOf`).
  const windowOfChat = (topic: NonNullable<ReturnType<typeof chatOfContext>>) => filingChatOf(topic, (child) => {
    const root = rootSessionKeyOf(ctx.db, child.sessionKey);
    return root === child.sessionKey ? null : ctx.getTopicBySessionKey(root)?.id;
  });
  const sheetUrlOfChat = (contextId: string) => {
    const topic = chatOfContext(contextId);
    return topic ? topicSheetUrl(ctx.db, windowOfChat(topic), contextId) : null;
  };
  const backgroundPages = createBackgroundPages({
    registry: nativeDelegateRegistry,
    link: backgroundShellLink,
    isBackground: (contextId) => [...(browserWsClients.get(contextId) ?? [])].some((ws) => ws.data._nativeDelegate && ws.data.backgroundHost),
    urlFor: (contextId) => browserService.listContexts().find((c) => c.id === contextId)?.url
      || findTaskTabOwner(ctx.db, contextId)?.tab.url
      || sheetUrlOfChat(contextId)
      || chatOfContext(contextId)?.browserState?.url
      || "about:blank",
    hasPane: paneAttachedTo,
    chatOf: (contextId) => {
      const topic = chatOfContext(contextId);
      if (!topic || topic.archived) return null;
      return { windowTopicId: windowOfChat(topic), sessionKey: topic.sessionKey };
    },
    isWorking: (sessionKey) => activeStreams.has(sessionKey),
    agentOf: (contextId) => {
      const taskId = findTaskTabOwner(ctx.db, contextId)?.taskId;
      const row = taskId && ctx.db.query("SELECT assigned_topic_id AS id FROM tasks WHERE id = ?").get(taskId) as { id: string | null } | null;
      const topic = row && row.id ? ctx.getTopicById(row.id) : null;
      return topic ? { topicId: topic.id, sessionKey: topic.sessionKey } : null;
    },
  });
  setBackgroundPages(backgroundPages);
  onTurnEnded(backgroundPages.restSession);

  const orchestratorSessionsRouter = createOrchestratorSessionsRouter(ctx);

  const filesRouter = createFilesRouter(ctx);

  const homeFilesRouter = createHomeFilesRouter(ctx);

  const voiceRouter = createVoiceRouter(ctx);

  const mediaRouter = createMediaRouter(ctx);

  const diskSpace = createDiskSpaceService({
    dataDir: ctx.APP_DATA_DIR,
    entries: spaceEntries({ mediaDir: join(ctx.APP_DATA_DIR, "media"), tempFolders: () => tempHygieneFolders(ctx.APP_DATA_DIR),
      rust: { ...rustCheckouts(ctx.db), packageDir: join(ctx.APP_DATA_DIR, "empty-cargo-package") } }),
    lowBelowGb: () => resolveWorktreeDiskFloorGb(),
    // Where the scanner is built, an entry weighs what clearing it gives back: `du` counts every clone in full.
    measureDir: async (path) => {
      const run = diskRoundRunner();
      return run ? weighOnce(run, path, catalogClosed(ctx.APP_DATA_DIR)) : diskUsage(path);
    },
  });
  const diskMap = createDiskMapService({
    dataDir: ctx.APP_DATA_DIR,
    roots: () => catalogRoots(ctx.APP_DATA_DIR, knownDiskRoots(ctx.db, ctx.APP_DATA_DIR)),
    closed: () => catalogClosed(ctx.APP_DATA_DIR),
    skipped: () => catalogSkipped(),
    hot: () => (sharedMachineHeat()?.level() ?? 0) > 0,
    writerOf: diskWriterOf(ctx.db),
  });
  const diskPeers = createDiskMapPeers({
    dataDir: ctx.APP_DATA_DIR,
    nodes: () => ctx.machineStore.list().flatMap((m) => (m.baseUrl && !isCloudBaseUrl(m.baseUrl) ? [{ id: m.id, name: m.name, baseUrl: m.baseUrl }] : [])),
    tokenOf: (id) => readNodeToken(ctx.STATE_DIR, id),
  });
  const diskSpaceRouter = createDiskSpaceRouter(ctx, diskSpace, { map: diskMap, peers: diskPeers });

  const branchesRouter = createBranchesRouter(ctx);

  // Chi conta come spettatore sta in browser-viewer-count.ts (puro, con i suoi
  // test): esclude i delegati nativi e chi ha la pane fuori dallo schermo, e NON
  // guarda la pausa dello screencast — vedi lì il perché.
  const browserRouter = createBrowserRouter(
    ctx, browserService, (c) => countSharedViewers(browserWsClients.get(c)), domHosts,
  );

  const cronRouter = createCronRouter(ctx);

  const contextRouter = createContextRouter(ctx);

  const terminalRouter = createTerminalRouter(ctx, claudeSessionTracker);

  // `spawn_agent` children on the Topics engine (openspec/changes/subagent-nativi):
  // a chat of their own, whose turns go through the chat route in this process.
  configureNativeSubagents({
    route: topicsRouter,
    isBusy: (sk) => activeStreams.has(sk),
    getTopicBySessionKey: ctx.getTopicBySessionKey,
    saveTopic: (topic, created) => {
      ctx.saveSingleTopic(topic);
      ctx.broadcastToAll({ type: created ? "topic:created" : "topic:updated", topic });
      // An archived child also leaves the attention rows: no badge left on a chat nobody sees.
      setClosed(topicSubject(topic.id), { archived: !!topic.archived });
    },
    loadMessages: (sk) => ctx.loadLocalMessages(sk),
    engineReady: () => tryGetProvider("topics")?.connected === true,
    // The same door as every archive: unread, ui_state, parked session, open ask.
    archive: (topic) => retirementConsequences.archiveTopic(topic.id, "subagent-end"),
    // And the unarchive's door to come back: flag, ui_state markers, retirement fact.
    reopen: (topic) => { reopenTopicFully(reopenDepsFor(ctx, ctx.broadcastToAll), topic.id); },
    // Its own children are read by the module itself (`subagentWakeState`).
    backgroundWork: (sk) => commandWakeState(sk) !== "none" || sessionHasBackgroundWork(sk),
    stopBackgroundWork: (sk) => { stopCommandWakesOf(sk); },
    stopOrphanServers: (sk) => { stopQuietCommandsOf(sk); },
    log: (m) => console.log(`[subagent-native] ${m}`),
    // The resume's own verdict (declared below, read only after the boot).
    cutTurnResumable: (sk) => cutTurnResumable(late.resumeCtx, sk),
  });

  // Deleting a terminal session closes any browser it opened (contextId
  // `term-<id>`): broadcast the pane close for every client + destroy the
  // server-side headless context. Best-effort — a native-only pane has no
  // headless context and destroyContext simply no-ops.
  setTerminalBrowserCloser((contextId) => {
    ctx.broadcastToAll({ type: "browser:close-pane", contextId });
    browserService.destroyContext(contextId).catch(() => {});
  });

  const statusRouter = createStatusRouter(ctx);

  const memoryRouter = createMemoryRouter(ctx);

  const mcpRouter = createMcpRouter(ctx);

  // Read-only: what the current session inherited from the user's setting sources.
  const sessionEnvironmentRouter = createSessionEnvironmentRouter(ctx);

  const checkpointsRouter = createCheckpointsRouter(ctx);

  const goalsRouter = createGoalsRouter(ctx);

  // Can each chat be closed, and what does it wait for (CHAT-CLOSE-02): the button, the row and the sweep below read this one verdict.
  const closeStates = startCloseStates({
    db: ctx.db,
    // `off` stops the automatic archive, not the reading of what a chat says.
    phrases: () => { const own = resolveFinishedSessionPhrases(); return own.length ? own : DEFAULT_CLOSE_PHRASES; },
    working: (topic) => activeStreams.has(topic.sessionKey)
      || turnInLine(topic.sessionKey)
      || getAttention(topicSubject(topic.id)).background.some((t) => !t.recurring && !isExternalWaitKind(t.kind)),
    asking: (topicId) => { const a = getAttention(topicSubject(topicId)); return a.state === "needs-you" ? a.detail ?? "" : null; },
    // The route runs `turn-end` hooks on the native runtime alone and never continues a sub-agent's chat.
    closingHook: () => {
      const hooks = defaultLifecycleHooks();
      const answer = !hooks.declares?.("turn-end") ? "none" : hooks.declaresEndOfWork?.() ? "declared" : "undeclared";
      return (topic) => (topic.madeBy !== "subagent" && (topic.provider ?? getDefaultProviderName()) === "topics" ? answer : "none");
    },
    broadcast: (message) => ctx.broadcastToAll(message),
    cardChanged: (taskId) => {
      const task = createTaskService(ctx.db).get(taskId)?.task;
      if (task) ctx.broadcastToAll({ type: "task:updated", projectId: task.projectId, task });
    },
    waitsChanged: noteExternalWaitChanged,
  });
  const closeStateRouter = createCloseStateRouter(ctx, closeStates);
  late.closeStates = closeStates;

  // The same list the board index uses, so the Plan names projects the way the Kanban does.
  const planRouter = createPlanRouter(ctx, { listProjectDirs: () => listSelectableProjectDirs(), forecaster: startPlanForecast(ctx) });

  // Always-on: serves /api/topics/:id/context-preview and /context-snapshots.
  // Independent of which provider is the default — every provider benefits
  // from the canonical envelope inspector (change `topic-context-canonical`).
  const contextPreviewRouter = createContextPreviewRouter(ctx);

  const dashboardRouter = createDashboardRouter(ctx);


  // The usage hub's quotas, Mac and services, read by ONE reader while a window
  // is connected and pushed as `hub:live` (server/lib/hub-live.ts).
  const cardLookup = (taskId: string): { status: string; waits: boolean } | null => {
    try {
      const t = createTaskService(ctx.db).get(taskId)?.task;
      return t ? { status: t.status, waits: cardWaitsOnPerson(t) } : null;
    } catch { return null; }
  };
  const waiting = createWaitingStore({ file: instanceEntryPath(WAITING_ITEMS, { appDataDir: ctx.APP_DATA_DIR }), cardOf: cardLookup });
  const hubLive = createHubLive({
    waiting,
    base: () => upstreamBase("TOPICS_HUB_URL", HUB_DEFAULT_URL),
    broadcast: (frame) => broadcastToAll(frame),
    // Only the primary reads the usage hub on its timer. Asked on every beat, not once at boot:
    // a node adopts a new primary's epoch while it runs.
    hasClients: () => wsClients.size > 0 && isThisServerPrimary(),
  });

  if (!quietSkip("usage hub live feed")) hubLive.start();
  // The hub's project budgets: the weekly brake of sub-agents and the defaults of a chat's new project.
  // A null source reads nothing: quiet mode never asks the hub.
  configureHubProjectBudget(quietSkip("usage hub project budgets") ? null : { base: () => upstreamBase("TOPICS_HUB_URL", HUB_DEFAULT_URL) });

  const hubRouter = createHubRouter(ctx, { live: hubLive, waiting });
  const usageRouter = createUsageRouter(ctx, { waiting });

  // ONE list of what waits for a person, and the number the badges say (`dockCount`).
  const needsYouList = (): NeedsYouRow[] => {
    const service = createTaskService(ctx.db);
    waiting.syncCards(cardLookup);
    const cards: NeedsYouCard[] = [];
    for (const status of ["review", "backlog", "todo", "in_progress"] as const) {
      for (const t of service.list({ scope: "all", status })) {
        if (cardWaitsOnPerson(t)) cards.push({ id: t.id, text: t.text, waitOnPerson: t.waitOnPerson, reviewPlace: t.reviewPlace, humanAskClass: t.humanAskClass ?? null, openQuestions: t.openQuestions, since: t.reviewAt ?? t.updatedAt });
      }
    }
    return collectNeedsYou({
      cards, entries: waiting.list(), snapshots: listAttentionSnapshots(), questions: listChatQuestions(ctx.db),
      nameOf: (subject) => {
        if (!subject.startsWith("topic:")) return null;
        const row = ctx.db.query("SELECT name FROM topics WHERE id = ?").get(subject.slice("topic:".length)) as { name?: string } | null;
        return row?.name ?? null;
      },
    });
  };
  const needsYouRouter = createNeedsYouRouter(ctx, { list: needsYouList });
  // The phone's badge comes from the same list the bell and the board count.
  setBadgeSource(() => badgeCount(resolveDockCount(), needsYouList(), Date.now()));
  // A finished subject nobody opens ages into seen, when the setting says so (0 = never).
  setInterval(() => {
    try { ageFinishedSubjects(resolveFinishedSeenAfterHours()); } catch (err) { console.warn("[attention] aging failed:", (err as Error)?.message || err); }
  }, 10 * 60_000).unref();

  const authRouter = createAuthRouter(ctx, {
    onCapabilityRevoked: async (capabilityId) => {
      const canceled = await late.taskDispatcher.revokeDelegatedCapability(capabilityId);
      await revokeRemoteDelegatedCapability(ctx, capabilityId);
      return canceled;
    },
  });


  // ── LA LICENZA: cosa è concesso su QUESTA installazione.
  //
  // Nasce presto e senza rete: il gettone è firmato e si verifica con la sola
  // chiave pubblica, quindi non c'è nessun momento dell'avvio in cui la macchina
  // aspetta una risposta da fuori per sapere cosa può fare. Senza gettone —
  // il caso normale — è il piano gratuito pieno, e nessuna riga di qui in poi
  // può renderlo meno di così (`server/lib/licenza.ts`).
  const licenzaSvc = creaServizioLicenza({
    stateDir: ctx.STATE_DIR,
    env: process.env,
    installationId: leggiInstallationId(ctx.STATE_DIR),
  });

  ctx.licenza = () => licenzaSvc;

  const licenseRouter = createLicenseRouter(ctx);

  // L'account: agganciare un'identità remota alla persona che è già qui. Nasce
  // SPENTO — senza `TOPICS_ACCOUNT_URL` la rotta risponde «non configurato» e
  // l'interfaccia non offre nulla — e non è un cancello: nessun ramo di
  // `server/routes/account.ts` può togliere una capacità locale (ORG-08).
  const accountRouter = createAccountRouter(ctx);

  const peopleRouter = createPeopleRouter(ctx);

  // Il pagamento, che NON è ciò che è concesso: `server/routes/billing.ts` può
  // solo passare un gettone a `licenzaSvc.installa`, che lo riverifica con la
  // chiave pubblica. Nasce SPENTO — senza `STRIPE_SECRET_KEY` la rotta risponde
  // «non configurato» — e nessun suo ramo può togliere una capacità locale.
  const billingRouter = createBillingRouter(ctx);


  /**
   * L'identita' risolta per una richiesta, deposta dal gate e letta dalle rotte.
   *
   * WeakMap e non un campo sulla Request: la Request non e' estendibile, e passare
   * l'identita' come argomento vorrebbe dire cambiare la firma di ogni router. La
   * chiave e' l'oggetto stesso, quindi la voce muore col ciclo di vita della
   * richiesta senza che nessuno debba ripulirla.
   *
   * Il punto e' che l'identita' si calcola UNA volta. Ricalcolarla nelle rotte
   * significherebbe due query e — peggio — due verita' possibili sullo stesso giro.
   */
  /**
   * The brain of the phone calls: `complete()` of the provider named by
   * TOPICS_VOICE_BRAIN_PROVIDER, or of the default one. Resolved at each call,
   * so a provider that comes up later is used from the next call.
   */
  const voiceBrainDoor = (): Complete | null => {
    const p = tryGetProvider(process.env.TOPICS_VOICE_BRAIN_PROVIDER?.trim() || undefined);
    return p ? (messages, options) => p.complete(messages, options) : null;
  };


  const identityByRequest = new WeakMap<Request, {
    role: 'owner' | 'guest';
    deviceId: string | null;
    principal: NonNullable<WSData["principal"]> | null;
    delegatedAuthorizationId?: string;
    delegatedCapabilityId?: string;
  }>();

  ctx.requestIdentity = (req: Request) => identityByRequest.get(req) ?? null;


  /**
   * Il filtro dei broadcast verso un OSPITE: prima il TIPO, poi l'ENTITÀ.
   *
   * Ripara ciò che era stato chiuso a forza. Per confinare un ospite avevo tolto
   * `/ws`, e il prezzo era che tutto ciò che gli condividi diventava una
   * fotografia da ricaricare a mano. Il socket torna, ma ciò che ci passa dentro è
   * nominato: i cinque frame delle schede e i cinque delle chat, e solo per le
   * risorse che quell'ospite ha davvero.
   *
   * Il verso in cui si sbaglia è deliberato: un frame nuovo non raggiunge gli
   * ospiti finché qualcuno non lo aggiunge all'allowlist. Un aggiornamento che
   * manca si nota e si corregge; una fuga no.
   */
  /**
   * I principali di un dispositivo, memorizzati finché il mondo non cambia.
   *
   * Questo predicato gira nel ciclo dei broadcast — per OGNI socket e per OGNI
   * frame — quindi risolvere ogni volta significherebbe due query in più a frame.
   * La memoria si invalida da sola sul contatore `principals_rev`, che i trigger
   * SQL muovono quando cambia un'appartenenza, una revoca o l'attribuzione di un
   * dispositivo: non è una scadenza a tempo, è il fatto che il dato è cambiato.
   * Una cache a scadenza qui vorrebbe dire una finestra in cui una revoca non ha
   * ancora effetto, ed è esattamente la cosa da non avere.
   */
  /**
   * The `stream:catchup` frames of the turns in flight whose topic `wants`.
   *
   * Trust the DB's `partial` flag as single source of truth: if the assistant
   * message was already finalized, the stream is over even though
   * `activeStreams` still has a stale entry (an `endStream` path that skipped
   * cleanup, a broadcast lost before this client reconnected). A catch-up there
   * would wedge the client's `streaming` state on for up to 3 min until the
   * watchdog clears it: random ghost spinners on chat tabs.
   *
   * The row is WRITTEN before it is read. Its `blocks`, the timeline the bubble
   * draws, go through a throttle that can be 15 s behind the stream, while
   * `content` comes from memory: the newcomer drew a timeline without its last
   * chunks, the frames after it appended, and the bubble kept a hole for the
   * rest of the turn (card 423e016f). `flushTurnBody` is the writer's own flush.
   *
   * The shape of the payload lives in `buildStreamCatchupFrame`: the legacy
   * `toolCalls` bucket is dropped when the blocks carry the same calls, and the
   * calls that are OVER travel with their large text blanked. Why, and what
   * stays whole, is documented there; the budget is
   * tests/integration/catchup-payload-weight.test.ts.
   */
  function streamCatchupFrames(wants: (topicId: string | undefined) => boolean): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    for (const [sessionKey, stream] of activeStreams.entries()) {
      const topicId = ctx.getTopicBySessionKey(sessionKey)?.id;
      if (!wants(topicId)) continue;
      flushTurnBody(sessionKey);
      const partial = getMessageById(stream.messageId);
      if (!partial || partial.partial !== true) {
        activeStreams.delete(sessionKey);
        turnLedger.set(sessionKey, "route", false);
        announceTurnEnded(sessionKey);
        continue;
      }
      frames.push(buildStreamCatchupFrame({ sessionKey, topicId, stream, partial }));
    }
    return frames;
  }


  /**
   * May a guest device receive this frame? The rule of every fan-out, named so a
   * frame sent to ONE socket outside the fan-outs goes through the same door.
   */
  ctx.setGuestBroadcastFilter({
    refreshSocketPrincipal(data) { refreshSocketPrincipal(ctx.db, data); },
    mayReceiveFrame(data, message) { return socketMayReceiveFrame(ctx.db, data, message); },
    // Le fan-out per topic non portano l'entità NEL frame: ce l'hanno come
    // argomento. Qui quindi si guarda il topic che si sta per consegnare, non
    // quello che il frame dichiara — molti di quei frame non lo nominano affatto.
    mayReadTopic(data, topicId) { return socketMayReadTopic(ctx.db, data, topicId); },
  });

  const processesRouter = createProcessesRouter(ctx);

  // PUNTO 1 (task e3240a22): inietta le closure nel manager DOPO che processes.ts
  // e' pronto. La closure viene letta solo alla chiamata, non alla costruzione.
  ctx.worktreeGcDeps.killTree = (pid, graceMs) => killProcessTree(pid, graceMs);

  ctx.worktreeGcDeps.listOwnedScripts = listOwnedScripts;

  // ─── Task auto-dispatch (Kanban "drag → agent in a tab") ───────────────────
  // The dispatcher is the ONLY place that starts a headless agent turn from a
  // board gesture. All its host-specific wiring — the in-process turn runtime,
  // worktree creation, project-path resolution — is assembled here and injected,
  // keeping server/services/task-dispatcher.ts host-agnostic and unit-tested.
  const DISPATCH_WORKSPACE_DIR = join(ctx.APP_DATA_DIR, "workspace");


  // Ad-hoc dirs the server already references: topic projectPaths + terminal
  // cwds. Most boards belong to projects opened this way (folder picker, Claude
  // terminals) that were never registered in the ProjectStore — without these
  // the dispatcher can't map their board id back to a directory. Same union
  // rationale as the icon-allowlist gate in routes/projects.ts.
  function dispatchExtraPaths(): string[] {
    const paths: string[] = [];
    // Only the column: `loadTopics()` rebuilds every Topic with its relations,
    // and the dispatcher asks for these paths on every tick (profiled
    // 2026-12-04: the hottest path of an idle server, ~12% of a core).
    try {
      for (const row of ctx.db.query("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''").all() as Array<{ project_path?: string }>) {
        if (row.project_path) paths.push(row.project_path);
      }
    } catch { /* best-effort source */ }
    try {
      for (const row of ctx.db.query("SELECT DISTINCT cwd FROM terminal_sessions").all() as Array<{ cwd?: string }>) {
        if (row.cwd) paths.push(row.cwd);
      }
    } catch { /* best-effort source */ }
    return paths;
  }


  /**
   * The dirs that are actually SELECTABLE boards: the dispatcher's union minus
   * internal catch-all plumbing, the home dir, config dot-dirs and vanished paths.
   */
  function listSelectableProjectDirs(): string[] {
    return buildProjectCandidates({
      projectStore: ctx.projectStore,
      workspaceDir: DISPATCH_WORKSPACE_DIR,
      extraPaths: dispatchExtraPaths,
    })
      .map((c) => c.path)
      .filter((p) => isSelectableProjectDir(p, { workspaceDir: DISPATCH_WORKSPACE_DIR, homeDir: homedir() }));
  }


  /**
   * Le conseguenze di un ritiro, legate una volta sola.
   *
   * Le usano tre chiamanti — la potatura dei topic dei tentativi (dispatcher), la
   * cascata di una tab chiusa e il riconcilio al boot. Se ognuno se le ricablasse,
   * saremmo di nuovo dove il task e' cominciato: tre posti che dicono cosa
   * significa «chiuso», e nessuno d'accordo con gli altri due.
   */
  const retirementConsequences: ReconcileDeps = {
    archiveTopic: (topicId, reason = "system") => {
      // The singleton has a durable transcript and must survive closing its
      // ordinary ChatPanel. Keep the raw registry identity here: even a damaged
      // backing Topic must never fall back into generic cleanup/archival.
      if (isGlobalOrchestratorTopic(ctx.db, topicId)) {
        clearRetirement(ctx.db, "topic", topicId);
        return;
      }
      const res = archiveTopicFully({
        getTopicById: ctx.getTopicById,
        saveSingleTopic: ctx.saveSingleTopic,
        loadUnread: ctx.loadUnread,
        saveUnreadEntries: ctx.saveUnreadEntries,
        broadcastToAll: ctx.broadcastToAll,
        purgeFromUiState: (id) =>
          purgeTopicFromUiState(ctx.db, ctx.broadcastToAll, id, (c) => browserService.destroyContext(c)),
        parkClaudeSession: parkTopicSession,
        recordRetirement: (id, at) => recordRetirement(ctx.db, "topic", id, at, reason),
        cancelPendingAsk: (sk, why) => closeAskedTurn({ ctx, abortRoute: topicsRouter }, sk, why),
        announceArchived: (id) => announceChatArchived(ctx.db, id),
        // The automatic sweep stops only the preview: work the session left detached survives.
        stopProcesses: reason === "finished-session" ? stopTopicPreview : stopTopicProcessesAndPreview,
      }, topicId);
      // Nessuna risposta HTTP da restituire qui: la purge fallita si logga, non
      // può fermare il ritiro (il task è finito comunque).
      if (res.purgeError) {
        console.error(`[archive] purge di ui_state fallita per topicId=${topicId}:`, res.purgeError);
      }
    },
    shouldRetireTopic: (topicId) => !isGlobalOrchestratorTopic(ctx.db, topicId),
    tabCloseArchives: () => tabCloseArchives(ctx.db),
    restoreTopic: (topicId) => {
      if (!isGlobalOrchestratorTopic(ctx.db, topicId)) return;
      const topic = ctx.getTopicById(topicId);
      if (!topic) return;
      clearRetirement(ctx.db, "topic", topicId);
      if (!topic.archived) return;
      topic.archived = false;
      topic.updatedAt = new Date().toISOString();
      ctx.saveSingleTopic(topic);
      setClosed(topicSubject(topicId), { archived: false });
      ctx.broadcastToAll({ type: "topic:archived", topic });
      ctx.broadcastToAll({ type: "topic:updated", topic });
    },
    retireTerminal: (sessionId) => { retireTerminalSession(sessionId, 'closed', 'topic-retirement'); },
  };


  // The periodic sweep and the early one after a cut (lib/resume-sweep-clock.ts).
  const resumeSweepClock = createResumeSweepClock(() => riprendiTurniInterrotti(late.resumeCtx, topicsRouter));

  function nudgeResumeSweep(): void {
    resumeSweepClock.nudge();
  }
  registerResumeNudge(nudgeResumeSweep);

  // A chat that said it is done, with nothing pending, is archived after 30 quiet minutes (empty setting = off).
  // A request of the person with no answer keeps the chat open and says so (KANBAN-REVIEW-REQUESTS-03).
  const requestAudit = createChatRequestAudit({
    db: ctx.db,
    nonce: newSenseNonce,
    judge: (prompt, nonce, cwd) => runSense(prompt, senseModelFor(null), cwd, nonce),
    say: (sessionKey, text) => {
      const topic = ctx.getTopicBySessionKey(sessionKey);
      if (!topic) return;
      const stored = ctx.appendLocalMessage(sessionKey, "assistant", text, undefined, [{ kind: "request-audit", text }]);
      ctx.broadcastToAll({ type: "message", sessionKey, message: { id: stored.id, role: "assistant", content: text, timestamp: stored.timestamp } });
      ctx.broadcastToAll({ type: "message:new", topicId: topic.id, sessionKey, role: "assistant", messageId: stored.id, content: text, preview: text.slice(0, 100) });
    },
    log: (m) => console.warn(m),
  });
  setInterval(async () => {
    try {
      // Read first: the sweep then judges turns and verdicts as they are after git answered.
      const unsaved = await sessionsWithUnsavedWork(ctx.db, closeStates.verdicts(), (cwd, args) => runGit(cwd, args, { timeoutMs: 10_000 }));
      // Judging takes time: only a chat that was asked about goes in this pass.
      const asked = new Set(resolveFinishedSessionPhrases().length === 0 ? [] : finishedSessionKeys(ctx.db, closeStates.verdicts()).filter((k) => !unsaved.has(k)));
      const held = await requestAudit([...asked]);
      sweepFinishedSessions({
        db: ctx.db,
        phrases: () => resolveFinishedSessionPhrases(),
        verdicts: () => closeStates.verdicts(),
        archive: (id) => retirementConsequences.archiveTopic(id, "finished-session"),
        isLive: (sk) => unsaved.has(sk) || sessionIsLive({
          turnRunning: (k) => activeStreams.has(k) || turnInLine(k),
          cliBackground: (k) => sessionBackgroundState(k) !== "none",
          childAgent: (k) => subagentWakeState(k) !== "none",
          commandRunning: (k) => [...runningScripts.values()].some((sp) => sp.status === "running" && sp.cmd?.sessionKey === k),
          openTodos: (k) => hasOpenTodos(ctx.db, k),
        }, sk) || !asked.has(sk) || held.has(sk),
        log: (m) => console.warn(m),
      });
    } catch (err) { console.warn("[finished-session] sweep failed:", (err as Error)?.message || err); }
  }, 5 * 60_000).unref();

  return { DISPATCH_WORKSPACE_DIR, accountRouter, authRouter, billingRouter, branchesRouter, browserRouter, checkpointsRouter, contextPreviewRouter, contextRouter, cronRouter, dashboardRouter, diskMap, diskSpace, diskSpaceRouter, dispatchExtraPaths, filesRouter, homeFilesRouter, goalsRouter, closeStateRouter, hubRouter, identityByRequest, licenseRouter, licenzaSvc, listSelectableProjectDirs, mcpRouter, mediaRouter, memoryRouter, needsYouList, nudgeResumeSweep, orchestratorSessionsRouter, peopleRouter, planRouter, processesRouter, resumeSweepClock, retirementConsequences, sessionEnvironmentRouter, statusRouter, streamCatchupFrames, terminalRouter, topicsRouter, usageRouter, needsYouRouter, voiceBrainDoor, voiceRouter, webrtcBridge };
}
