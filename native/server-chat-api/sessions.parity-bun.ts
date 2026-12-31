/**
 * The Bun side of `sessions.parity.test.ts`: the real routers of `server/routes`,
 * with every module of another owner replaced by a fake that answers from
 * `world.r` and notes what it was asked to do, as the Rust driver does.
 * One case per line in, one answer per line out.
 */
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = join(import.meta.dir, "../..");
const at = (path: string) => join(root, path);

// stdout carries the protocol: the routes' own logging is dropped.
console.log = console.warn = console.error = () => {};

let world: any = { r: {} };
let effects: any[] = [];
const r = (name: string, arg: string = ""): any => {
  const value = world.r?.[name];
  if (value && typeof value === "object" && "$by" in value) return value.$by[arg] ?? null;
  return value ?? null;
};
const log = (name: string, ...args: unknown[]) => void effects.push([name, JSON.parse(JSON.stringify(args.map((a) => a ?? null)))]);
const flag = (name: string, arg?: string) => r(name, arg) === true;
const marked = (row: any, key: string) => ({ ...row, [key]: true });
const fake = (path: string, exports: Record<string, unknown>) => mock.module(at(path), () => exports);

// ------------------------------------------------------------- the modules ---
fake("scripts/lib/retention/transcript-retention.ts", { readTranscriptJsonl: (path: string, fs: any) => (fs.existsSync(path) ? fs.readFileSync(path, "utf-8") : null) });
fake("server/db/compaction-markers.ts", {
  getCompactionMarkersBySession: (_: unknown, key: string) => r("compaction_markers", key) ?? [],
  insertCompactionMarkerIfNew: (_: unknown, marker: unknown) => { log("insert_compaction_marker", marker); return r("stored_marker"); },
});
fake("shared/lean-tool-call.ts", { leanMessagesForWire: (m: any[]) => m, leanMessagesForHistory: (m: any[]) => m });
fake("server/services/global-orchestrator-session.ts", {
  isGlobalOrchestratorSession: (_: unknown, key: string) => flag("is_global_orchestrator_session", key),
  isEligibleGlobalOrchestratorSession: (_: unknown, key: string) => flag("is_eligible_global_orchestrator_session", key),
  isGlobalOrchestratorTopic: (_: unknown, id: string) => flag("is_global_orchestrator_topic", id),
  ensureGlobalOrchestratorSession: (deps: any) => {
    if (r("ensure_error")) throw new Error(r("ensure_error"));
    const existing = r("existing_coordinator");
    if (existing) return { topic: structuredClone(existing), created: false };
    const topic = deps.createTopic();
    deps.saveTopic(topic);
    return { topic, created: true };
  },
  presentGlobalOrchestratorTopic: (_: unknown, topic: any) => marked(topic, "presented"),
});
fake("shared/prompt-number.ts", {
  CONTEXT_PREFIX: "[Chat messages since your last reply",
  MACHINE_ROW_SQL: `typeof(blocks) = 'text' AND (blocks LIKE '%"kind":"goal-nudge"%' OR blocks LIKE '%"kind":"command-wake"%')`,
  promptNumbers: (thread: any[], machine: Set<string>) => {
    log("prompt_numbers", thread.map((m) => m.id), [...machine].sort());
    return new Map(Object.entries(r("prompt_numbers") ?? {}));
  },
});
fake("shared/message-blob.ts", { decodeCol: (v: unknown) => (typeof v === "string" ? v : null) });
fake("server/lib/turn-body-flush.ts", { flushTurnBody: (key: string) => log("flush_turn_body", key), stopTurnBodyOf: () => {} });
fake("server/lib/stream-catchup-frame.ts", { asReplayed: (row: any) => marked(row, "replayed"), withLiveToolTails: (row: any) => marked(row, "tails") });
fake("server/lib/live-tool-tail.ts", { streamOfRow: () => ({}) });
fake("server/lib/media-size.ts", { withMediaSizes: (row: any) => row });
fake("shared/chat-find.ts", {
  CHAT_FIND_MAX_HITS: 500,
  appendChatFind: (result: any, messages: any[], query: string, opts: any) => {
    log("append_chat_find", messages.map((m) => m.id), query, opts.matchCase);
    result.total += messages.length;
  },
});
fake("server/lib/agent-auth.ts", { agentAuthOk: (req: Request) => req.headers.has("x-agent") });
fake("server/lib/person-signature.ts", {
  isVerifiedPerson: async (req: Request) => req.headers.has("x-verified"),
  personOnlyBody: (action: string) => ({ error: `person only: ${action}` }),
});
fake("server/lib/request-signer.ts", { resolveRequestSigner: (req: Request) => ({ kind: req.headers.has("x-human") ? "human" : "none" }) });
fake("server/lib/canonical-project-path.ts", { canonicalProjectPath: (p: string) => p });
fake("server/lib/client-project-path.ts", { clientProjectPathRefused: (_: unknown, p: string) => flag("client_path_refused", p), CLIENT_PROJECT_PATH_ERROR: "refused path" });
fake("server/lib/chat-move.ts", {
  hasMoveGrant: (_: unknown, key: string) => flag("has_move_grant", key),
  setMoveGrant: (_: unknown, key: string, granted: boolean, by: string) => log("set_move_grant", key, granted, by),
  moveChat: (_: unknown, actor: unknown, id: string, to: unknown) => { log("move_chat", actor, id, to); return r("move_chat", id); },
});
fake("server/services/archive-topic.ts", { reopenTopicFully: () => {} });
fake("server/routes/topics-ui-state.ts", { reopenDepsFor: () => ({}) });
fake("server/attention/store.ts", {
  setClosed: (subject: string) => log("reopen_attention", subject),
  turnStarted: (subject: string) => log("turn_started", subject),
  turnEnded: (subject: string, outcome: unknown) => log("turn_ended", subject, outcome),
});
fake("shared/attention.ts", { topicSubject: (id: string) => id });
fake("server/routes/terminal.ts", { getTerminalSessionById: (key: string) => r("terminal_session", key) ?? undefined });
fake("server/lib/session-control-core.ts", {
  switchTopicCore: (cur: any, target: string) => { log("switch_topic", cur.id, target); return r("switch_topic", target); },
  createTopicCore: (cur: any, title: string) => { log("create_topic", cur.id, title); return { topic: { id: "new-topic-id" } }; },
});
fake("server/usage/hub-project-budget.ts", { seedChatProjectUnlessCard: (_: unknown, key: string, name: string) => log("seed_chat_project", key, name) });

// abort
const provider = (name: string, key = "") => ({
  name,
  connected: !flag("provider_disconnected", key),
  abort: async (sk: string, _: unknown, cause: string) => log("provider_abort", sk, cause),
  unregisterStreamHandler: () => {},
  resetSession: async (sk: string) => log("reset_session", sk),
  sendToSession: async (sk: string, text: string) => log("send_to_session", sk, text),
});
fake("server/providers/index.ts", { getProvider: () => provider("codex"), getDefaultProviderName: () => "default", registeredProviders: () => [] });
fake("server/providers/background-probes.ts", {
  stopBackgroundOnly: async (key: string, cause: string) => { log("stop_background_only", key, cause); return r("background", key); },
  sessionAttentionBackground: () => null,
});
fake("server/db/activity-log.ts", {
  logStopPressed: (a: any) => log("log_stop_pressed", a.sessionKey, a.topicId),
  logMachineStop: (a: any) => log("log_machine_stop", a.sessionKey, a.topicId, a.cause, a.messageId),
});
const isMachine = (cause: string) => cause !== "user" && cause !== "send-now";
fake("server/lib/abort-cause.ts", {
  isMachineStop: isMachine,
  machineStopToolError: (cause: string) => `stopped: ${cause}`,
  stopCauseOf: (_: unknown, cause: unknown) => (typeof cause === "string" ? cause : "user"),
  stopReachesSubagents: (_: unknown, cause: unknown) => cause !== "send-now",
  isInternalRequest: () => false,
});
fake("server/lib/machine-stop-notice.ts", { leaveMachineStopNotice: (_: unknown, a: any) => log("machine_stop_notice", a.sessionKey, a.topicId, a.cause, a.answeredMessageId) });
fake("shared/clear-messages-policy.ts", { shouldHonorClearMessages: (_: unknown, count: number) => ({ shouldWipe: count <= 1 }) });
fake("server/routes/clearPolicy.ts", { clearActionFor: (p: any) => ({ kind: r("clear_action", p.key) ?? (p.name === "abort" ? "reset" : "none") }) });
fake("server/services/subagent-wake.ts", { writeQueuedWakesAsRows: (key: string) => log("write_queued_wakes", key) });
fake("server/lib/native-subagents.ts", { stopNativeChildrenOf: async (key: string) => { log("stop_native_children", key); return r("stopped_children", key) ?? 0; } });
fake("server/lib/human-hold.ts", { releaseHumanHold: (key: string, why: string) => log("release_human_hold", key, why) });
fake("server/providers/turn-end-registry.ts", { recordTurnEnd: (key: string, info: any) => log("record_turn_cancelled", key, info.cause, info.turnId), recordTurnStart: () => {}, takeTurnEnd: () => null, resetTurnEndRegistry: () => {} });
fake("server/providers/stop-reason.ts", { cancelled: (cause: string) => ({ cause }) });

// commands
fake("server/routes/subagentProcesses.ts", { subagentProcesses: (sessions: any[]) => sessions });
fake("server/routes/commandRouting.ts", { declaredProviderName: (p: string | null | undefined) => p ?? "default", reasoningElsewhereMessage: (name: string) => `reasoning on ${name}` });
fake("server/lib/background-notice.ts", { refreshAndSay: (_: unknown, __: unknown, ___: unknown, what: Record<string, boolean>) => { const k = Object.keys(what)[0]!; log("refresh", k); return r("refresh", k) ?? {}; } });
fake("server/lib/chat-fork-store.ts", {
  consumeFork: (_: unknown, key: string) => log("consume_fork", key),
  insertChatFork: (_: unknown, row: unknown) => { plan.fork = row; },
});
fake("server/routes/processes.ts", { topicCommandProcesses: (id: string) => r("command_processes", id) ?? [], commandWakeState: () => null });
fake("server/routes/live-work.ts", { liveChildrenOf: () => r("live_children"), liveWorkOf: (_: unknown, topic: any) => ({ of: topic.id }) });

// fork
let plan: any = {};
fake("shared/chat-fork.ts", {
  forkModeFor: (name: string) => r("fork_mode", name),
  isSideQuestionTopicId: (id: string) => id.startsWith("side-question-"),
  SIDE_QUESTION_TOPIC_PREFIX: "side-question-",
});
fake("server/lib/chat-fork.ts", {
  cliForkBlocker: (thread: any[], point: number, opts: any) => { log("cli_fork_blocker", thread.length, point, opts?.last ?? null); return r("fork_blocker"); },
  copyThreadForFork: (thread: any[]) => thread.map((m) => marked(m, "copied")),
  forkPointIndex: (thread: any[]) => thread.findLastIndex((m) => m.role === "assistant"),
});
fake("server/lib/chat-tools.ts", {
  LIMITED_CHAT_PROVIDER: "topics",
  insertChatTools: (_: unknown, __: string, tools: string[]) => { plan.tools = tools; },
  readChatTools: (_: unknown, key: string) => (flag("limited_tools", key) ? ["x"] : null),
  requestedChatTools: (t: unknown) => (t === undefined || t === null ? null : Array.isArray(t) && t.every((x) => typeof x === "string") ? t : undefined),
});
fake("server/lib/side-question.ts", {
  cleanupStaleSideQuestions: async () => 0,
  deleteSideQuestion: async (_: unknown, topic: any) => { log("delete_side_question", topic.id); const e = r("delete_side_error", topic.id); if (e) throw new Error(e); },
});

// edit
fake("server/context/index.ts", {
  assembleTopicContext: (_: unknown, a: any) => { log("assemble_context", a.sessionKey, a.providerName, a.userMessageOverride.content, a.userMessageOverride.messageId, a.historyOverride.map((m: any) => m.id)); return a; },
  adaptEnvelope: (a: any) => ({ history: [{ role: "system", content: "ctx" }], userContent: a.userMessageOverride.content }),
});
fake("server/lib/message-author.ts", { autoreDaIdentita: () => ({ authorPersonId: "person-1", authorDeviceId: null }) });
let gateway: any = null;
fake("server/lib/gateway-sse-consumer.ts", { makeGatewaySseProcessor: (deps: any) => { gateway = deps; return { consumeGateway: async () => {
  log("pipe_stream", deps.sessionKey, deps.partialMsgId);
  await deps.forwardToClient(new TextEncoder().encode("piped"));
  await deps.closeClient();
} }; } });
fake("server/routes/regenerate-evidence.ts", { regenerationPromptBlock: (calls: unknown[] | null | undefined) => `BLOCK ${calls?.length ?? 0}` });
fake("server/lib/quiescence.ts", { providerSurvivesRestart: () => false, turnSurvivesRestart: () => false });
fake("server/lib/subagent-store.ts", {
  getSubagentBySessionKey: (_: unknown, key: string) => r("subagent", key),
  isAdoptedSubagent: (_: unknown, id: string) => flag("adopted", id),
});

// -------------------------------------------------------------- the routers ---
const { createHistoryRouter, createToolDetailRouter, createHistoryFindRouter } = await import(at("server/routes/history.ts"));
const { createChatMoveRoutes } = await import(at("server/routes/chat-move.ts"));
const { createOrchestratorSessionsRouter } = await import(at("server/routes/orchestrator-sessions.ts"));
const { createSessionControlRoutes } = await import(at("server/routes/topics-session-control.ts"));
const { createChatAbortRoutes } = await import(at("server/routes/topics-abort.ts"));
const { createCommandRoutes } = await import(at("server/routes/topics-commands.ts"));
const { createForkRouter } = await import(at("server/routes/fork.ts"));
const { createEditRouter } = await import(at("server/routes/edit.ts"));
const { sessionStatus } = await import(at("server/routes/sessionStatus.ts"));
const markers = await import(at("server/routes/stream-markers.ts"));
const policy = await import(at("server/routes/historyCleanupPolicy.ts"));
const { resolveFullIdSessionKey } = await import(at("server/routes/chat-session-key.ts"));

function matchRoute(pathname: string, pattern: string) {
  const want = pattern.split("/"), got = pathname.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i]!.startsWith(":")) params[want[i]!.slice(1)] = decodeURIComponent(got[i]!);
    else if (want[i] !== got[i]) return null;
  }
  return params;
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

const messagesOf = (key: string) => structuredClone(r("load_local_messages", key) ?? []);
/** In place, as `hydrateMessageBodies` fills a row. */
const hydrate = (row: any) => { log("hydrate", row.id); row.hydrated = true; return row; };

function context(db: any) {
  return {
    db, json, matchRoute,
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    errorResponse: (status: number, message: string) => json({ error: message }, status),
    broadcastToAll: (f: unknown) => log("broadcast", f),
    broadcastToTopicSubscribers: (f: unknown) => log("broadcast", f),
    getTopicById: (id: string) => (plan.topic?.id === id ? plan.topic : structuredClone(r("topic_by_id", id)) ?? undefined),
    getTopicBySessionKey: (key: string) => structuredClone(r("topic_by_session_key", key)) ?? undefined,
    saveSingleTopic: (t: unknown) => { plan.topic ??= t; log("save_topic", t); },
    countTopics: () => r("count_topics") ?? 0,
    topicIdsInProject: () => [],
    loadTopics: () => ({}),
    slugify: (n: string) => n.toLowerCase().replaceAll(" ", "-"),
    requestIdentity: (req: Request) => (req.headers.has("x-guest") ? { role: "guest" } : null),
    resolveTopicCwd: () => null,
    loadThreadSkeleton: (key: string) => structuredClone(r("load_thread_skeleton", key) ?? []),
    loadThreadRows: (rows: any[]) => rows.map((n) => structuredClone(r("row", n.id))).filter(Boolean),
    loadLocalMessages: (key: string) => messagesOf(key),
    loadActiveThread: (key: string) => structuredClone(r("load_active_thread", key) ?? []),
    hydrateMessageBodies: (rows: any[]) => rows.map(hydrate),
    messageBodyHydrator: () => hydrate,
    getMessageById: (id: string) => {
      const message = r("get_message_by_id", id);
      if (message) return structuredClone(message);
      const parent = r("message_parent_id", id);
      return parent ? { id, parentId: parent } : undefined;
    },
    getMessageSessionKey: (id: string) => r("message_session_key", id),
    appendLocalMessage: (key: string, role: string, content: string) => log("append_local_message", key, role, content),
    saveLocalMessages: (key: string, m: unknown[]) => { plan.messages = m; log("save_local_messages", key, m); },
    countMessagesBySession: (key: string) => r("count_messages", key) ?? 0,
    isStreaming: (key: string) => r("is_streaming", key) ?? undefined,
    getStreamContent: (key: string) => r("stream_content", key),
    turnLedger: {
      stateOf: (key: string) => r("turn_state", key) ?? undefined,
      isOpen: (key: string) => flag("turn_open", key),
      noteEnd: (key: string) => log("note_ledger_stopped", key),
    },
    SESSIONS_DIR: world.sessions_dir ?? "/nowhere",
    BASE_DIR: world.base_dir ?? "/nowhere",
    activeStreams: new Map(),
    updateLastMessage: (key: string, patch: any, opts: any) => {
      if (patch.endReason === "stopped") { log("finalize_stopped_row", key, opts.rowId, patch.content, patch.thinking); return { id: opts.rowId, content: patch.content }; }
      log("finish_row", key, opts.rowId, patch.content);
    },
    discardIfEmptyTurn: (key: string, row: any) => { log("discard_if_empty", key, row?.id); return r("discarded", key); },
    endStream: (key: string, opts?: any) => { if (opts) log("end_stream", key, opts.closedBecause, opts.cancelQuestions); return r("end_stream", key) ?? []; },
    createBranchMessage: (key: string, parent: string, _: string, content: unknown, author: unknown) => { log("create_branch_message", key, parent, content, author); return { id: "new-row" }; },
    createBranchPartialMessage: (key: string, parent: string) => { log("create_branch_partial", key, parent); return { id: "partial-row" }; },
    startStream: (key: string, id: string) => log("start_stream", key, id),
    updateStreamContent: () => {},
    addToolCallToLastMessage: () => {},
    updateToolCallResult: () => {},
  } as any;
}

async function run(c: any) {
  if (c.pure) {
    const [x, y, z] = c.args;
    switch (c.pure) {
      case "status": return { result: sessionStatus({ sessionKey: x, topic: y, modelloDiRipiego: z }) };
      case "delta": return { result: markers.computeCleanBroadcastDelta(x, y) };
      case "strip": return { result: markers.stripSlowAnnotation(x) };
      case "live": return { result: policy.isTurnStillLive({ streamInMemory: x, hasPartialRows: y, brokerState: z }) };
      case "consult": return { result: policy.shouldConsultBroker({ streamInMemory: x, hasPartialRows: y }) };
      case "full_key": {
        const topic = (map: any, k: string) => (map[k] ? { sessionKey: map[k] } : undefined);
        return { result: resolveFullIdSessionKey({ getTopicBySessionKey: (k: string) => topic(y, k), getTopicById: (i: string) => topic(z, i) } as any, x) };
      }
      case "pretty": return { result: JSON.stringify(x, null, 2) };
    }
  }
  world = c.world;
  effects = [];
  plan = {};
  const db = new Database(world.db ?? ":memory:");
  // The writes a route makes through `db` are noted, not run.
  const real = db.prepare.bind(db);
  const wrapped: any = {
    query: (sql: string) => db.query(sql),
    transaction: (f: () => void) => () => {
      f();
      if (plan.topic) effects = effects.filter((e) => e[0] !== "save_topic" && e[0] !== "save_local_messages");
      log("write_fork", { topic: plan.topic, messages: plan.messages ?? [], fork: plan.fork, tools: plan.tools ?? null, claudeSession: plan.claude ?? null });
    },
    prepare: (sql: string) => {
      const one = (result: unknown) => ({ get: () => result, all: () => [], run: () => {} });
      if (sql.startsWith("UPDATE messages SET parent_id")) return { run: () => {} };
      if (sql.startsWith("DELETE FROM messages")) return { run: (id: string) => log("delete_message", id) };
      if (sql.startsWith("UPDATE messages SET partial = 0")) return { run: (id: string) => log("close_partial", id) };
      if (sql.startsWith("SELECT COUNT(*) AS n FROM topics")) return one({ n: r("count_topics") ?? 0 });
      if (sql.includes("claude_code_sessions")) return { run: (sessionKey: string, claudeSessionId: string, createdAt: string) => { plan.claude = { sessionKey, claudeSessionId, createdAt }; } };
      if (sql.includes("MAX(sort_order)")) return one({ max_order: 0 });
      if (sql.includes("MAX(branch_index)")) return one({ max_idx: 0 });
      if (sql.trim().startsWith("INSERT INTO messages")) return { run: (_: string, key: string, role: string, content: string) => log("create_root_sibling", key, role, content) };
      if (sql.includes("active_branches")) return { run: () => {} };
      return real(sql);
    },
  };

  const url = new URL(c.url, "http://parity");
  const req = new Request(url, { method: c.method, headers: c.headers, body: c.method === "GET" || c.method === "DELETE" ? undefined : c.body ?? "" });
  const ctx = context(wrapped);
  const abortProvider = () => ({ ...provider("abort", c.key), key: c.key });
  const projects = {
    scaffoldProject: (name: string) => { log("scaffold_project", name); const e = r("scaffold_error", name); if (e) throw new Error(e); return { dir: `/projects/${name}`, exists: flag("project_exists", name) }; },
    bindTopicToProject: (id: string, dir: string, o: any) => { log("bind_topic_to_project", id, dir, o.focus, o.gesture); return !flag("bind_fails", id); },
    moveTerminalPaneToProject: (t: any, dir: string) => log("move_terminal_pane", t.id, dir),
    resolveProjectRef: (ref: string, o: any) => { log("resolve_project_ref", ref, o.trustRawPaths); return r("resolve_project_ref", ref); },
    getWorkspaceProjects: () => r("workspace_projects") ?? [],
    getProjectIdForTopic: (id: string) => r("project_id", id),
  };
  const commandProvider = (key: string) => {
    const p: any = { ...provider("commands", key), key };
    const compact = r("compact_now", key);
    if (compact) p.compactNow = () => compact;
    return p;
  };
  let router: any;
  switch (c.router) {
    case "history": router = createHistoryRouter(ctx, {
      matchHistoryRoute: (p: string) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
      providerForSessionKey: (key: string) => ({
        brokerTurnState: async () => r("broker_turn_state", key) ?? "unknown",
        getHistory: async (_: string, limit: number) => { log("provider_history", key, Number.isFinite(limit) ? limit : null); const e = r("provider_history_error", key); if (e) throw new Error(e); return r("provider_history", key); },
      }) as any,
    }); break;
    case "tool_detail": router = createToolDetailRouter(ctx); break;
    case "find": router = createHistoryFindRouter(ctx); break;
    case "move": router = createChatMoveRoutes(ctx); break;
    case "orchestrator": router = createOrchestratorSessionsRouter(ctx); break;
    case "control": router = createSessionControlRoutes(ctx, { projects: projects as any }); break;
    case "abort": {
      const stream = r("active_stream", c.key);
      if (stream) ctx.activeStreams.set(c.key, { ...stream, abortController: { abort: () => log("abort_controller", c.key) } });
      router = createChatAbortRoutes(ctx, {
        resolveProvider: () => { const e = r("provider_error", c.key); if (e) throw new Error(e); return abortProvider() as any; },
        goalLoop: { stopWaiting: () => {} } as any,
      });
      break;
    }
    case "commands": router = createCommandRoutes(ctx, {
      resolveProvider: (topic: any) => {
        const e = r("list_sessions_error", topic?.id);
        if (e) throw new Error(e);
        const list = r("list_sessions", topic?.id);
        return (list ? { listSessions: async () => list } : {}) as any;
      },
      providerForSessionKey: (key: string) => commandProvider(key) as any,
      defaultModelOfDeclaredProvider: (p: string | null | undefined) => r("default_model", p ?? ""),
      projects: projects as any,
    }); break;
    case "fork": router = createForkRouter(ctx, { resolveProvider: (t: any) => { const e = r("provider_error", t.id); if (e) throw new Error(e); return {
      name: r("provider", t.id) ?? "topics",
      forkPoint: (key: string, atText?: string) => { log("fork_point", key, atText ?? null); return r("fork_point", key); },
    } as any; } }); break;
    case "edit": {
      const answering: any = { name: "fake", complete: async (messages: unknown) => {
        const key = r("message_session_key", c.id);
        log("complete", key, messages);
        const e = r("complete_error", key);
        if (e) throw new Error(e);
        return { content: r("complete", key) ?? "" };
      } };
      if (flag("has_stream_http")) answering.streamHTTP = async (messages: unknown, o: any) => {
        log("stream_http", o.sessionKey, messages);
        const e = r("stream_error", o.sessionKey);
        if (e) { const err = new Error(e); if (e === "abort") err.name = "AbortError"; throw err; }
        const refused = r("stream_refused", o.sessionKey);
        return refused ? new Response(refused.text, { status: refused.status }) : new Response("upstream");
      };
      router = createEditRouter(ctx, { resolveProvider: () => answering, updateUnreadCount: (id: string) => log("update_unread", id) });
      break;
    }
  }
  let response: Response | null;
  try {
    response = await router(req, url, url.pathname, c.method);
  } catch (e) {
    if (e instanceof URIError) response = json({ error: "URI error" }, 500);
    else throw e;
  }
  const body = response ? await response.text() : null;
  db.close();
  return { status: response?.status ?? null, body, effects };
}

for await (const line of createInterface({ input: process.stdin })) {
  let answer: unknown;
  try { answer = await run(JSON.parse(line)); } catch (e: any) { answer = { crash: String(e?.stack ?? e) }; }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
