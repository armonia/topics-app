/**
 * @covers RUSTSRV-05
 * The streaming half of the chat turn, Bun against Rust: the same scripted
 * provider events run through Bun's real `chat-{stream-setup,handler,timers,
 * finalize,failure}.ts` and through `stream_driver`, with the same fakes for
 * everything those files call. The two traces of calls and SSE frames must match.
 *
 * Run: bun test ./native/server-chat-api/stream.parity.test.ts
 */
import { beforeAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

import { PIN_YOUR_QUESTION } from "../../server/services/declared-wait";

// Read before the fake below replaces the module.
const PIN = PIN_YOUR_QUESTION;
const START = 1_800_000_000_000;
const RealDate = Date;

// ── the world of one scenario ────────────────────────────────────────────────
let cfg: any = {};
let now = START;
let log: { c: string; a: unknown[] }[] = [];
let sse: string[] = [];
let timers: { at: number; seq: number; id: number; fn: () => void }[] = [];
let seq = 0;
let waiting = new Map<string, number>();
let waited = 0;
let hookResolve: ((v: unknown) => void) | null = null;
let goalResolve: ((v: unknown) => void) | null = null;
let dispatches = new Map<string, { resolve: (v: any) => void; reject: (e: unknown) => void }[]>();

const clean = (v: unknown) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const say = (c: string, ...a: unknown[]) => void log.push({ c, a: clean(a) as unknown[] });
const patchOf = (p: any) => ({ ...p, ...("partial" in p ? { clearsPartial: true } : {}) });

const pending = (name: string) =>
  new Promise<any>((resolve, reject) => {
    dispatches.set(name, [...(dispatches.get(name) ?? []), { resolve, reject }]);
  });

// ── modules of other cards, faked ────────────────────────────────────────────
const from = (path: string) => `../../server/${path}`;
// Each fake starts from the real module, so a name the turn starts importing
// does not stop the whole file from loading.
const fake = (path: string, exports: Record<string, unknown>) => {
  const real = require(from(path));
  mock.module(from(path), () => ({ ...real, ...exports }));
};
const logged = (kind: string) => (entry: unknown) => say("log", kind, entry);

function install() {
  fake("lib/human-wait", {
    createHumanWaitLedger: () => ({
      open: (id: string, at: number) => void (waiting.has(id) || waiting.set(id, at)),
      close: (id: string, at: number) => { const f = waiting.get(id); if (f !== undefined) { waited += at - f; waiting.delete(id); } },
      closeAll: (at: number) => { for (const f of waiting.values()) waited += at - f; waiting.clear(); },
      totalMs: () => waited,
    }),
  });
  fake("providers/claude/woken-turn", {
    cartelloRisveglio: (_: boolean, source: unknown) => [clean({ kind: "woken", source })],
    commandWakeBanner: (exit: any) => (exit ? [{ kind: "woken", source: exit.processId }] : []),
  });
  fake("lib/turn-body-persist", {
    createTurnBodyPersist: () => ({
      request: (withText: boolean, bytes: number, force: boolean) => say("persist", withText, bytes, force),
      dispose: () => say("disposeBody"), flush: () => {}, stop: () => {},
    }),
  });
  fake("lib/ripresa-boot", { outageCutPickedUp: () => true });
  fake("lib/final-text-tail", {
    nativeResultText: (_: string, m: any) => m?.result ?? null,
    missingFinalText: (content: string, _: unknown, text: string | null) => (text && !content.includes(text) ? text : ""),
  });
  fake("lib/late-answer-lane", { createLateAnswerLane: () => ({ isOpen: () => false }) });
  fake("lib/turn-body-flush", {
    patchOpenTool: () => () => {},
    registerTurnBodyFlush: (sk: string) => { say("registerFlush", sk); return () => say("releaseFlush"); },
    stopTurnBodyOf: (row: string) => say("stopTurnBody", row),
  });
  mock.module("../../shared/types", () => ({ isAwaitingHuman: (s: string) => s === "waiting_for_input" }));
  mock.module("../../shared/message-blob", () => ({ decodeCol: (v: unknown) => v ?? null }));
  mock.module("../../shared/error-text", () => ({ readableErrorText: (e: string) => `readable: ${e}` }));
  mock.module("../../shared/provider-hold", () => ({ providerHoldKey: (p: string) => (p.startsWith("claude") ? "claude" : p) }));
  mock.module("../../shared/tool-detail", () => ({
    deriveToolDetail: (name: string, _: unknown, result?: string, o?: { failed?: boolean }) => clean({ type: "unknown", name, result, failed: o?.failed }),
  }));
  fake("usage/turn-usage", {
    emptyTurnUsage: () => ({ calls: 0, promptTokens: 0, completionTokens: 0 }),
    accumulateTurnUsage: (l: any, u: any) => ({ calls: l.calls + 1, promptTokens: l.promptTokens + (u.inputTokens ?? 0), completionTokens: l.completionTokens + (u.outputTokens ?? 0) }),
    turnUsageWire: (l: any) => ({ promptTokens: l.promptTokens, completionTokens: l.completionTokens, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0 }),
  });
  fake("usage/pricing", {
    calculateCostWithCache: () => 0,
    callsCostUsd: (calls: any[], model: string) => {
      if (model === "unknown") throw new Error("unknown model");
      return calls.reduce((n, c) => n + (c.outputTokens ?? 0), 0) * 0.001;
    },
  });
  fake("usage/usage-update", {
    buildContextUpdate: (o: any) => ({ usage: { used: o.tokens, size: o.windowTokens ?? 200000 }, estimated: o.windowTokens == null }),
  });
  fake("lib/tool-output-store", { restoreBlocksJson: (_db: unknown, _id: string, v: unknown) => v });
  fake("lib/quiescence", {
    providerSurvivesRestart: () => true,
    turnSurvivesRestart: (o: any) => o.providerReattaches || o.boardCard,
  });
  fake("providers/turn-end-registry", {
    recordTurnStart: (sk: string, turn: string, o: unknown) => say("turnStart", sk, turn, o),
    recordTurnEnd: (sk: string, info: unknown) => say("turnEnd", sk, info),
    readTurnEnd: () => (cfg.deposited ? { info: cfg.deposited, atMs: START } : undefined),
  });
  fake("lib/abort-cause", { isInternalRequest: () => false, isMachineStop: (c?: string) => c === "land" });
  fake("lib/sse-ping", { startSsePing: () => () => say("stopPing"), createSseNudge: () => ({ touch: () => {}, stop: () => {} }) });
  fake("lib/tool-call-times", {
    toolTimesOfRow: () => new Map(Object.entries(cfg.adopted ?? {})),
    firstTimes: (a: any, b: any) => clean({ startedAt: a?.startedAt ?? b?.startedAt, endedAt: a?.endedAt ?? b?.endedAt }),
  });
  fake("lib/chat-turn-origin", { isAutomaticWake: (b: any) => !!b.wake, isNudge: (b: any) => !!b.nudge });
  fake("lib/user-row-marks", { answersWakeRow: () => !!cfg.wakeRow });
  fake("services/agent-census", { boardTaskForSession: () => null });
  fake("lib/boot-partial-sweep", { closeKeptPartials: (_: unknown, sk: string) => say("closeKept", sk) });
  fake("routes/reattachMerge", {
    replayedView: (_: unknown, blocks: unknown) => blocks,
    mergeReattachedRow: (snap: any, cur: any) => ({ content: cur.content || snap.content, thinking: cur.thinking, blocks: cur.blocks, ...(snap.toolCallsJson != null ? { toolCallsJson: snap.toolCallsJson } : {}) }),
  });
  fake("lib/sqlite-busy", { writeWhenFree: (_: string, fn: () => unknown) => fn(), warnIfBusy: () => () => {} });
  fake("lib/soft-timer-suspension", {
    toolsSuspendSoftTimer: (o: any) => (o.providerSignalsExecStart ? o.executing > 0 : o.announced > 0),
  });
  fake("db/activity-log", {
    logStreamAborted: logged("aborted"), logStreamComplete: logged("complete"), logStreamError: logged("error"),
    logStreamRecovered: logged("recovered"), logStreamSoftTimeout: logged("soft_timeout"), logStreamHardTimeout: logged("hard_timeout"),
  });
  fake("providers/stop-reason", {
    cancelled: (cause: string, detail?: string) => clean({ end: "cancelled", cause, detail }),
    classifyTurnError: (m: string) => ({ end: "error", cause: m.includes("429") ? "rate-limit" : "provider-error" }),
    isAcpStopReason: (e: string) => ["end_turn", "max_tokens", "refusal", "cancelled"].includes(e),
  });
  fake("lib/interrupted-turn-block", {
    appendInterruptedVerdict: (blocks: unknown[], v: any) => [...blocks, { kind: "error", text: v.text, cause: v.cause }],
  });
  fake("lib/live-tool-tail", {
    rememberLiveToolTail: (_: unknown, id: string, partial: string) => say("rememberTail", id, partial),
    forgetLiveToolTail: (_: unknown, id: string) => say("forgetTail", id),
  });
  fake("providers/claude/background-shell", { classifyShellToolResult: () => cfg.shell ?? null });
  fake("routes/processes", {
    registerBackgroundShell: (s: unknown) => say("registerShell", s),
    noteBackgroundShellOutput: (sk: string, id: string, o: unknown) => say("shellOutput", sk, id, o),
    closeBackgroundShell: (sk: string, id: string) => say("closeShell", sk, id),
    commandWakeState: () => ({ backgroundRunning: false }),
  });
  fake("providers/session-pids", { getSessionCliPid: () => 42 });
  fake("lib/watched-chat", { chatIsOpenInAWindow: () => !!cfg.chatOpen });
  fake("lib/answer-relay", { onFirstModelEvent: (h: unknown) => h });
  fake("lib/finalized-turn-guard", { guardFinalizedTurn: (h: unknown) => h });
  fake("browser-tool-dispatcher", {
    dispatchBrowserToolCall: (name: string, args: unknown, topic: any) => { say("dispatchBrowser", name, args, topic.id); return pending(name); },
    providerRunsBrowserToolsItself: (p: string) => p === "topics",
    resolveContextIdForTopic: (t: any) => `ctx-${t.id}`,
  });
  class ControlToolError extends Error {}
  fake("control-tools", {
    ControlToolError,
    isControlTool: (n: string) => n === "switch_topic",
    dispatchControlToolCall: (name: string, args: unknown, topic: any) => { say("dispatchControl", name, args, topic.id); return pending(name); },
  });
  fake("browser-tools-adapters", { isPassthroughProvider: (p: string) => p === "anthropic" });
  fake("db/compaction-markers", {
    insertCompactionMarkerIfNew: (_: unknown, o: any) => {
      say("insertCompaction", o.sessionKey, o.topicId, o.afterMessageId, o.marker);
      return { id: "mark-1", afterMessageId: o.afterMessageId, trigger: o.marker.trigger, preTokens: o.marker.preTokens ?? null, createdAt: 1 };
    },
    backfillPostTokens: (_: unknown, sk: string, tokens: number) => {
      say("backfill", sk, tokens);
      return cfg.backfill ? { id: "mark-1", afterMessageId: null, trigger: "manual", preTokens: 500, postTokens: tokens, createdAt: 1 } : null;
    },
  });
  fake("services/goals", {
    getActiveGoal: () => (cfg.goal ? { id: "goal-1" } : null),
    replaceSteps: (_: unknown, id: string, steps: unknown) => say("replaceSteps", id, steps),
  });
  fake("db/session-context", { recordSessionContext: (_: unknown, row: unknown) => say("sessionContext", row) });
  fake("providers/codex/usage-limit", { parseCodexUsageLimit: (e: string) => (e.includes("codex-limit") ? { untilMs: 5 } : null) });
  fake("providers/claude/usage-limit", { parseClaudeUsageLimit: (e: string) => (e.includes("claude-limit") ? { untilMs: 9 } : null) });
  fake("lib/provider-hold", {
    clearRuntimeHold: (p: string) => say("clearHold", p),
    setProviderHold: (h: unknown) => say("setHold", h),
    holdUntilLabel: () => "label",
    holdForBillingFailure: (p: string) => { say("holdBilling", p); return { untilMs: 7 }; },
    isProviderHeld: () => false,
  });
  fake("providers/index", { registeredProviders: () => [] });
  fake("providers", { registeredProviders: () => [] });
  fake("providers/usage-fallback", {
    isBillingFailedError: (e: string) => e.includes("402"),
    applyUsageFallback: (o: any) => {
      if (!o.error.includes("spent")) return null;
      say("fallback", o.error, o.currentProvider);
      o.topic.provider = "other";
      return "other";
    },
    fallbackNotice: (a: string, b: string) => `moved ${a} ${b}`,
    trailingFallbackNotice: (e: string) => (e.includes("NOTE:") ? e.slice(e.indexOf("NOTE:")) : null),
  });
  fake("lib/codex-login-watch", { rememberCodexHoldLogin: () => say("rememberCodex") });
  fake("lib/resume-sweep-clock", { nudgeResumeSoon: () => say("nudgeResume") });
  fake("lib/tool-finalize-status", {
    failedToolText: (r: string, n?: string) => r || `failed ${n ?? "?"}`,
    toolOutcomeAtTurnEnd: (reason: string) => (reason === "done" ? { status: "success" } : { status: "error", error: `${reason} cut` }),
  });
  fake("lib/cancelled-notice", {
    avvisoPerTurno: (i: any, o: any) => (i.end === "cancelled" && !i.cause ? null : `⚠️ notice end=${i.end} cause=${i.cause ?? "-"} produced=${o.haProdotto} resumes=${o.riprendeDaSolo}`),
    outageCutNotResent: (cause: string, _: unknown, direct: () => boolean) => cause === "outage" && !direct(),
    resumesByItself: (cause: string) => cause === "server-shutdown",
    abortLogTitle: (i: any) => `aborted by ${i.cause ?? "-"}`,
  });
  const carriesWork = (r: any) => !!(r.toolCallsJson || r.blocksJson);
  fake("routes/crashedTurnNotice", {
    rowCarriesWork: carriesWork,
    sendFailureNotice: (row: any, e: string) => (row && carriesWork(row) ? null : `⚠️ failed: ${e}`),
    shortErrorDetail: (e: string) => e,
  });
  fake("lib/plan-approval", {
    findPlanAwaitingApproval: (blocks: any[]) => {
      const b = blocks.find((x) => x.toolCall?.name === "ExitPlanMode");
      return b ? { toolCallId: b.toolCall.id, text: "the plan" } : null;
    },
    planApprovalSchema: () => ({ kind: "plan" }),
    shouldAskPlanApproval: (o: any) => o.reason === "done" && o.permissionMode === "plan" && !!o.plan,
  });
  fake("lib/autonomy-mode", { permissionModeForAutonomy: (a?: string) => (a === "ask" ? "plan" : "default") });
  fake("attention/wire", { planApprovalOpened: (sk: string, id: string, text: string) => say("planOpened", sk, id, text) });
  fake("services/goal-continuation", { backgroundOfTurn: () => ({ backgroundRunning: false }) });
  fake("services/declared-wait", {
    PIN_YOUR_QUESTION: PIN,
    alreadyAskedToPin: () => false,
    reconcileDeclaredWait: (_: unknown, wait: unknown) => { say("reconcileWait", wait); return { changed: false, askAgent: !!cfg.askToPin }; },
  });
  fake("services/open-questions", { listOpenQuestions: () => [] });
  fake("services/hook-continuation", {
    continueAfterTurnEndHook: (o: unknown) => say("continueHook", o),
    goalBoughtTurn: (v: unknown) => v === true,
    hookChainLength: () => cfg.chain ?? 0,
    lastRowIdOf: () => "row-1",
  });
  fake("lib/question-outlives-asker", { sessionHasOpenQuestion: () => !!cfg.openQuestion });
  fake("lib/subagent-runtime", { subagentWakeState: () => ({}) });
  fake("lib/attach-media-of-turn", {
    attachMediaOfTurn: ({ sessionKey, topicId, requestStartMs, toolsOfTurn, ownRow }: any) =>
      say("attachMedia", { sessionKey, topicId, requestStartMs, toolsOfTurn, rowId: ownRow.rowId }),
  });
  fake("services/app-settings", { resolveTurnCheckpointsEnabled: () => true, resolveWorktreeRootSetting: () => null });
  fake("services/turn-checkpoints", {
    captureTurnCheckpoint: async (p: string, sk: string, label: string, side: string) => say("checkpoint", p, sk, label, side),
  });
  fake("boot/chat-preview", { onChatTurnEnd: (id: string, o: unknown) => say("chatTurnEnd", id, o) });
}

// ── Bun's side: the turn scope the five units share ──────────────────────────
let units: Record<string, any>;

function scopeOf(input: any) {
  const activeStreams = new Map<string, any>();
  const topic = input.topic ? structuredClone(input.topic) : null;
  const kept = new Set<string>();
  const panels = {
    add: (id: string) => kept.add(id),
    delete: (id: string) => kept.delete(id),
  };
  const watched = (messageId: string) =>
    new Proxy<any>({ messageId, ...(cfg.unattended ? { unattended: true } : {}), keptPanels: panels }, {
      set(t, k, v) {
        if (k === "slow") say("slow", v);
        if (k === "retry") say("retry", v);
        if (k === "unattended") say("unattended");
        t[k] = v;
        return true;
      },
      deleteProperty(t, k) {
        if (k === "slow") say("slow", false);
        if (k === "retry") say("retry", null);
        delete t[k as string];
        return true;
      },
    });
  const opened = (kind: string) => (sk: string) => {
    say("openRow", sk, kind);
    return { id: "row-1", parentId: "user-1", timestamp: new RealDate(now - 5000).toISOString(), ...(cfg.reusedBody !== undefined ? { reusedBody: cfg.reusedBody } : {}) };
  };
  const db = {
    prepare: (sql: string) => ({
      get: () => {
        if (sql.includes("compaction_markers")) return cfg.openCompaction ? { post_tokens: null } : undefined;
        if (sql.includes("ORDER BY sort_order")) return { id: cfg.lastRowId ?? "row-1" };
        const r = cfg.row;
        return r ? { content: r.content, thinking: r.thinking, tool_calls: r.toolCallsJson, blocks: r.blocksJson } : undefined;
      },
    }),
    run: (sql: string, args: unknown[]) => {
      if (sql.includes("SET tool_calls")) say("setRowToolCalls", args[1], args[0]);
      else say("closeRowAsError", args[0]);
    },
  };
  const turn: any = {
    streamState: "streaming",
    MIRRORED: { mirroredInBlocks: true },
    sessionKey: input.sessionKey,
    matchedTopic: topic,
    body: input.body,
    isWoken: !!input.woken,
    isReattach: !!input.reattach,
    resumeAttempt: input.resumeAttempt ?? 0,
    dispatched: !!input.dispatched,
    boardAgentTurn: !!input.dispatched,
    sentByPerson: !!input.sentByPerson,
    idempotencyKey: input.idempotencyKey,
    sentEpoch: input.sentEpoch ?? undefined,
    overrideModel: input.overrideModel ?? undefined,
    spawnedModel: input.spawnedModel ?? undefined,
    explicitProvider: input.explicitProvider ? { name: input.explicitProvider } : null,
    forcedGlobalProvider: input.forcedGlobal ? { name: "forced" } : null,
    globalOrchestrator: !!input.global,
    nativeChildChat: false,
    turnCheckpointMark: input.checkpoint ?? null,
    WORKSPACE_DIR: "/work",
    carry: null,
    req: {},
    deps: {},
    ssePingMs: undefined,
    db,
    ctx: { db, activeStreams, wsClients: new Set(), getMessageById: () => null, resolveTopicCwd: () => null },
    topicProvider: {
      name: input.provider,
      capabilities: new Set(cfg.toolPhases ? ["tool-phases"] : []),
      isTurnProcessAlive: () => !!cfg.alive,
      resyncStream: (sk: string) => { say("resync", sk); return Promise.resolve(false); },
      unregisterStreamHandler: (sk: string) => say("unregister", sk),
      abort: (sk: string, _: unknown, reason: string) => { say("abort", sk, reason); return Promise.resolve(); },
    },
    isStreaming: () => undefined,
    createPartialMessage: opened("new"),
    reuseHeadstoneOrCreate: opened("woken"),
    reuseOrCreatePartialForReattach: opened("reattach"),
    startStream: (sk: string, id: string, _: unknown, survives: boolean, broker: boolean) => {
      say("startStream", sk, id, survives, broker);
      activeStreams.set(sk, watched(id));
    },
    startTurnAttention: (t: any, board: boolean) => say("startAttention", t?.id, board),
    endTurnAttention: (t: any, frame: unknown, extra?: unknown) => say("endAttention", t.id, frame, extra ?? {}),
    broadcastToAll: (f: unknown) => say("all", f),
    broadcastToTopicSubscribers: (id: string, f: unknown) => say("topic", id, f),
    broadcastStreamToTopic: (f: unknown, id?: string) => (id ? say("topic", id, f) : say("all", f)),
    updateLastMessage: (sk: string, patch: any, o?: { rowId: string }) => {
      say("updateMessage", sk, patchOf(patch), o?.rowId);
      return cfg.rowGone ? null : { id: "row-1" };
    },
    endStream: (sk: string, o: any) => { say("endStream", sk, o.rowId, o.keepAwaiting ?? []); return structuredClone(cfg.interrupted ?? []); },
    updateStreamContent: (sk: string, c: string, t: string) => say("streamContent", sk, c, t),
    updateStreamActivity: (sk: string) => say("streamActivity", sk),
    addToolCallToLastMessage: (sk: string, tc: unknown, o: { rowId: string }) => say("addToolCall", sk, tc, o.rowId),
    updateToolCallResult: (sk: string, id: string, r: string, e: string | undefined, x: any, o: { rowId: string }) => say("toolResult", sk, id, r, e, x.endedAt, o.rowId),
    updateToolCallFields: (sk: string, id: string, p: unknown, o: { rowId: string }) => say("toolFields", sk, id, p, o.rowId),
    detectLocalhostAutoNav: (w: string, t: any) => say("localhost", w, t?.id),
    watchSessionForSubagents: (id: string, sk: string) => say("watchSubagents", id, sk),
    browserNavigatedTopics: { add: (id: string) => say("navigated", id) },
    browserService: {},
    controlDispatchDeps: {},
    saveSingleTopic: (t: unknown) => say("saveTopic", t),
    finalizeTurnActivity: (t: any, o?: { visible?: boolean }) => say("turnActivity", t.id, o?.visible),
    discardIfEmptyTurn: (sk: string, m: unknown) => { say("discard", sk, m); return cfg.discard ? "row-1" : null; },
    appendLocalMessage: (sk: string, _: string, content: string) => { say("appendAssistant", sk, content); return { id: "note-1", timestamp: "2026-01-02T03:04:05.000Z" }; },
    updateUnreadCount: (id: string) => say("unread", id),
    findNewMediaFiles: async () => [],
    updateLastMessageWithMedia: () => {},
    autoBindProject: (t: any) => say("autoBind", t.id),
    backgroundForAttention: () => cfg.background ?? null,
    extractFinalText: (m: any) => m?.text ?? null,
    captureProviderUsage: (m: any) => {
      if (!m?.usage) return;
      Object.assign(turn, { usagePromptTokens: m.usage.prompt, usageCompletionTokens: m.usage.completion, costCents: 3, usageModel: "m" });
    },
    hooks: input.hooks ? { run: (_: string, e: unknown) => { say("runHook", e); return new Promise((r) => (hookResolve = r)); } } : undefined,
    goalLoop: { onTurnEnd: (t: unknown) => { say("goalTurnEnd", t); return new Promise((r) => (goalResolve = r)); }, resend: () => {} },
  };
  return turn;
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

async function bunRun(scenario: any) {
  cfg = scenario.cfg;
  now = START; log = []; sse = []; timers = []; seq = 0; waiting = new Map(); waited = 0; dispatches = new Map(); hookResolve = goalResolve = null;
  const turn = scopeOf(scenario.input);
  units.createFailureHandlers(turn);
  units.setupTurnStream(turn);
  turn.rollbackInlineSent = () => say("undoInline");
  const reader = turn.readable.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sse.push(decoder.decode(value).replace(/^data: /, "").replace(/\n\n$/, ""));
    }
    sse.push("<closed>");
  })();
  units.armTurnTimers(turn);
  units.createFinalizeStream(turn);
  units.createStreamHandler(turn);
  const h = turn.handler;
  for (const s of scenario.steps) {
    switch (s.ev) {
      case "text": h.onTextDelta(s.text, ""); break;
      case "thinkingStart": h.onThinkingStart(); break;
      case "thinkingEnd": h.onThinkingEnd(); break;
      case "thinking": h.onThinkingDelta(s.text); break;
      case "toolStart": h.onToolStart(s.id, s.name, s.args); break;
      case "toolExec": h.onToolExecStart(s.id); break;
      case "toolUpdate": h.onToolUpdate(s.id, s.partial); break;
      case "toolActivity": h.onToolActivity(s.id); break;
      case "retryEvent": h.onRetry(s.info); break;
      case "toolArgs": h.onToolArgsUpdate(s.id, s.args, { partial: !!s.partial }); break;
      case "ask": h.onUserInputRequired(s.id, "ask", s.schema); break;
      case "subAgent": h.onSubAgentUpdate(s.id, s.snapshot); break;
      case "toolResultEvent": h.onToolResult(s.id, s.result, s.isError); break;
      case "toolUsage": h.onToolUsage(s.id, s.usage); break;
      case "compaction": h.onCompaction(s.marker); break;
      case "command": h.onCommandAnswer(s.answer); break;
      case "plan": h.onPlan(s.steps); break;
      case "callUsage": h.onCallUsage(s.usage); break;
      case "contextSize": h.onContextSize(s.tokens, s.model, s.window); break;
      case "done": h.onDone(s.message); break;
      case "error": h.onError(s.error); break;
      case "aborted": h.onAborted(s.message); break;
      case "externalAbort": turn.externalAbort.abort(); break;
      case "failure": say("failureWire", turn.closeTurnWithFailure(s.error, turn.partialMsg.id)); break;
      case "browserDone":
      case "controlDone": {
        const d = dispatches.get(s.name)!.shift()!;
        if (s.error != null) d.reject(new Error(s.error));
        else d.resolve(s.result);
        break;
      }
      case "hookVerdict": goalResolve?.(s.goalBought); await settle(); hookResolve?.(s.verdict); break;
      case "advance": {
        const until = now + s.ms;
        for (;;) {
          timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
          if (!timers.length || timers[0].at > until) break;
          const t = timers.shift()!;
          now = t.at;
          t.fn();
          await settle();
        }
        now = until;
        break;
      }
      default: throw new Error(`unknown step ${s.ev}`);
    }
    await settle();
  }
  return { log, sse };
}

async function rustRun(scenario: unknown) {
  const proc = Bun.spawn([join(import.meta.dir, "target/debug/stream_driver")], { stdin: new Blob([JSON.stringify(scenario)]), stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return JSON.parse(out);
}

const frames = (lines: string[]) => lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : l));

// ── scenarios ────────────────────────────────────────────────────────────────
const topic = { id: "topic-1", projectPath: "/work/p", autonomyLevel: "yolo" };
const input = (extra: object = {}) => ({ sessionKey: "topic:aaaa", topic, body: {}, provider: "anthropic", sentByPerson: true, idempotencyKey: "k1", ...extra });
const text = (t: string) => ({ ev: "text", text: t });
const tool = (id: string, name = "Bash", args: object = { command: "ls" }) => ({ ev: "toolStart", id, name, args });
const result = (id: string, r = "ok", isError = false) => ({ ev: "toolResultEvent", id, result: r, isError });
const advance = (ms: number) => ({ ev: "advance", ms });
const done = (message: unknown = null) => ({ ev: "done", message });
const tail = advance(5_000);

const scenarios: [string, any, any[], any?][] = [
  ["plain answer", {}, [text("Hello "), text("the the "), { ev: "thinking", text: "hmm" }, done({ usage: { prompt: 3, completion: 4 } }), tail]],
  ["fifteen deltas save once, localhost split", {}, [...Array.from({ length: 12 }, (_, i) => text(i === 3 ? "see local" : i === 4 ? "host:4000 now 😀 " : "x ")), { ev: "thinkingStart" }, { ev: "thinkingEnd" }, done(), tail]],
  ["empty reply says so", {}, [done(), tail]],
  ["empty reply of a wake is discarded", { discard: true }, [done(), tail], { woken: true, body: { wokenSource: "monitor" } }],
  ["final text the stream did not carry", {}, [text("Part. "), done({ text: "Final words", turnEnd: { end: "end_turn" } }), tail]],
  ["native result field", {}, [done({ result: "native end" }), tail]],
  ["cut by the output cap", {}, [text("half"), done({ turnEnd: { end: "max_tokens" } }), tail]],
  ["refusal carries its cause", {}, [done({ turnEnd: { end: "refusal" } }), tail]],
  ["error end on the done leg", {}, [text("x"), done({ turnEnd: { end: "error", cause: "api-unavailable" } }), tail]],
  ["provider error", {}, [text("a"), { ev: "error", error: "boom" }, tail]],
  ["provider error on an empty turn", {}, [{ ev: "error", error: "429 too many NOTE: switched" }, tail]],
  ["codex usage limit and fallback", {}, [{ ev: "error", error: "codex-limit spent" }, tail], { provider: "codex" }],
  ["claude usage limit, billing", {}, [{ ev: "error", error: "claude-limit 402 spent" }, tail], { provider: "claude-code", explicitProvider: "claude-code", topic: { ...topic, provider: "claude-code" } }],
  ["no fallback for a per-message provider", {}, [{ ev: "error", error: "spent" }, tail], { explicitProvider: "x", topic: { ...topic, provider: "y" } }],
  ["stopped by the person", { discard: true }, [{ ev: "aborted", message: null }, tail]],
  ["stopped by the person mid work", {}, [text("a"), tool("t1"), { ev: "aborted", message: { text: "a longer", usage: { prompt: 1, completion: 1 } } }, tail]],
  ["cut by a shutdown", {}, [text("a"), { ev: "aborted", message: { turnEnd: { end: "cancelled", cause: "server-shutdown" } } }, tail]],
  ["stop the machine wanted", {}, [tool("t1"), { ev: "aborted", message: { turnEnd: { end: "cancelled", cause: "land" } } }, tail]],
  ["outage cut", {}, [text("a"), { ev: "aborted", message: { turnEnd: { end: "error", cause: "outage" } } }, tail]],
  ["a callback after the end is ignored by finalize", {}, [text("a"), done(), done(), { ev: "error", error: "late" }, tail]],
  ["tool lifecycle", { toolPhases: false }, [text("do "), tool("t1"), { ev: "toolUpdate", id: "t1", partial: "li" }, { ev: "toolUsage", id: "t1", usage: { inputTokens: 5, outputTokens: 20 } }, result("t1"), tool("t2", "Read", {}), result("t2", "", true), text("done"), done(), tail], { overrideModel: "m" }],
  ["queued tools with phases", { toolPhases: true }, [tool("t1"), tool("t2"), advance(200_000), { ev: "toolExec", id: "t1" }, advance(200_000), result("t1"), { ev: "toolExec", id: "t2" }, result("t2"), done(), tail]],
  ["partial then whole arguments", {}, [{ ev: "toolStart", id: "t1", name: "Write" }, { ev: "toolArgs", id: "t1", args: { p: "a" }, partial: true }, { ev: "toolArgs", id: "t1", args: { p: "ab" } }, { ev: "toolArgs", id: "none", args: {} }, { ev: "toolExec", id: "none" }, result("t1"), done(), tail]],
  ["a tool with no result at the end is a success", {}, [tool("t1"), done(), tail]],
  ["cut turn leaves no successful tool", {}, [tool("t1"), { ev: "error", error: "x" }, tail]],
  ["interrupted asks are announced", { interrupted: [{ id: "t9", result: "r", error: "gone", endedAt: 5 }] }, [done(), tail]],
  ["a question opens and closes", {}, [tool("t1", "ask_user_question", {}), { ev: "ask", id: "t1", schema: { q: 1 } }, advance(90_000), result("t1", "yes"), done(), tail]],
  ["unattended turn refuses the panel", { unattended: true }, [tool("t1", "ask", {}), { ev: "ask", id: "t1", schema: {} }, result("t1", "no", true), done(), tail]],
  ["unattended but watched keeps the panel open", { unattended: true, chatOpen: true }, [tool("t1", "ask", {}), { ev: "ask", id: "t1", schema: {} }, result("t1", "refused", true), done(), tail]],
  ["woken turn marks the stream unattended", { wakeRow: true }, [done(), tail], { resumeAttempt: 1, body: { processExit: { processId: "p1" } } }],
  ["sub-agent snapshots", {}, [tool("t1", "Task", {}), { ev: "subAgent", id: "t1", snapshot: { subAgentType: "x", actions: [{ a: 1 }], finished: false } }, result("t1", "sub agent done"), text("Subagent spawned"), done(), tail]],
  ["sessions_spawn watches", {}, [tool("t1", "sessions_spawn", {}), result("t1"), done(), tail]],
  ["plan becomes goal steps", { goal: true }, [{ ev: "plan", steps: [{ s: 1 }] }, done(), tail]],
  ["plan without a goal", {}, [{ ev: "plan", steps: [] }, done(), tail]],
  ["plan approval is asked", {}, [tool("t1", "ExitPlanMode", {}), done(), tail], { topic: { ...topic, autonomyLevel: "ask" } }],
  ["live usage and context", { backfill: true, openCompaction: true }, [{ ev: "callUsage", usage: { inputTokens: 10, outputTokens: 30, model: "m" } }, { ev: "contextSize", tokens: 1000, model: "m", window: 5000 }, { ev: "contextSize", tokens: 1000 }, { ev: "callUsage", usage: { inputTokens: 1, outputTokens: 1 } }, done(), tail]],
  ["compaction and command answer leave nothing", { discard: true }, [{ ev: "compaction", marker: { trigger: "manual", preTokens: 900 } }, { ev: "command", answer: { command: "/x", text: "t", outcome: "ok" } }, done(), tail]],
  ["retry notice clears at the next event", {}, [{ ev: "retryEvent", info: { attempt: 1, maxAttempts: 3, delayMs: 100, reason: "overloaded" } }, text("back"), done(), tail]],
  ["browser tool run by the route", {}, [tool("t1", "browser_open", { url: "http://a" }), { ev: "browserDone", id: "t1", name: "browser_open", args: { url: "http://a" }, result: { url: "http://b" } }, done(), tail]],
  ["browser tool that resolves an error", {}, [tool("t1", "browser_open", { url: "http://a" }), { ev: "browserDone", id: "t1", name: "browser_open", args: { url: "http://a" }, result: { error: "closed" } }, done(), tail]],
  ["browser tool that throws", {}, [tool("t1", "browser_click", {}), { ev: "browserDone", id: "t1", name: "browser_click", args: {}, error: "nope" }, done(), tail]],
  ["control tool", {}, [tool("t1", "switch_topic", { id: "z" }), { ev: "controlDone", id: "t1", name: "switch_topic", result: "switched" }, tool("t2", "switch_topic", {}), { ev: "controlDone", id: "t2", name: "switch_topic", error: "no such" }, done(), tail]],
  ["background shell starts", { shell: { kind: "start", shellId: "s1", outputPath: "/o", command: "sleep 1" } }, [tool("t1"), result("t1"), done(), tail]],
  ["background shell output", { shell: { kind: "output", shellId: "s1", output: "o", exitCode: 0 } }, [tool("t1"), result("t1"), done(), tail]],
  ["background shell killed", { shell: { kind: "kill", shellId: "s1" } }, [tool("t1"), result("t1"), done(), tail]],
  ["slow then recovered", {}, [text("a"), advance(61_000), text("b"), done(), tail]],
  ["slow then done in the grace window", {}, [text("a"), advance(61_000), done(), tail]],
  ["grace expiry times the turn out", {}, [text("a"), advance(125_000), done(), tail]],
  ["grace expiry on an empty board turn", {}, [advance(125_000), tail], { dispatched: true }],
  ["grace extends while the process lives", { alive: true }, [advance(200_000), advance(31 * 60_000), done(), tail]],
  ["hard cap on a dead process", { toolPhases: false }, [tool("t1"), advance(31 * 60_000), tail]],
  ["tool suspends the soft timer", {}, [tool("t1"), advance(300_000), result("t1"), advance(61_000), done(), tail]],
  ["external abort", { deposited: { end: "cancelled", cause: "stale" } }, [text("a"), { ev: "externalAbort" }, done(), tail]],
  ["external abort with nothing deposited", {}, [{ ev: "externalAbort" }, tail]],
  ["reattach merges the adopted row", { reusedBody: true, row: { content: "old", thinking: null, toolCallsJson: "[1]", blocksJson: "[]" }, adopted: { t1: { startedAt: 11, endedAt: 22 } } }, [tool("t1"), result("t1"), done(), tail], { reattach: true }],
  ["reattach that opened its own row", { reusedBody: false, discard: true }, [done(), tail], { reattach: true }],
  ["checkpoint after the turn", {}, [done(), tail], { checkpoint: { projectPath: "/work/p", label: "l" }, resumeAttempt: 2 }],
  ["hook asks for one more turn", { chain: 1, background: { count: 1, kinds: ["shell"], tasks: { a: 1 } } }, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: true, continueWith: "again" }, goalBought: false }], { hooks: true, provider: "topics", sentEpoch: 1 }],
  ["a wait with nothing pinned asks for the pin", { askToPin: true }, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: true }, goalBought: false }], { hooks: true, provider: "topics" }],
  ["a channel chat's wait is not reconciled", { askToPin: true }, [text("a"), done(), tail], { topic: { ...topic, icon: "Discord" } }],
  ["hook failure writes a line",{}, [text("a"), done(), tail, { ev: "hookVerdict", verdict: { ok: false, reason: "stderr" }, goalBought: false }], { hooks: true, provider: "topics" }],
  ["no topic", {}, [text("a"), { ev: "thinking", text: "t" }, tool("t1"), result("t1"), done(), tail], { topic: null }],
  ["unbound topic is auto bound, global does not", {}, [text("a"), done(), tail], { topic: { id: "topic-2" }, checkpoint: null }],
  ["global orchestrator", {}, [tool("t1", "switch_topic", {}), text("localhost:3000"), done(), tail], { global: true, topic: { id: "topic-2" } }],
  ["the turn never started, row empty", {}, [{ ev: "failure", error: "no engine" }, tail]],
  ["the turn never started, row with work", { row: { content: "", thinking: null, toolCallsJson: null, blocksJson: "[{\"kind\":\"text\",\"text\":\"w\"}]" } }, [{ ev: "failure", error: "late" }, tail]],
  ["the turn never started, row not last, blocks unreadable", { lastRowId: "other", row: { content: "", blocksJson: "{", toolCallsJson: null } }, [{ ev: "failure", error: "e" }, tail]],
];

beforeAll(async () => {
  const build = Bun.spawnSync(["cargo", "build", "--quiet", "--bin", "stream_driver"], { cwd: import.meta.dir, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("cargo build failed");
  install();
  units = {
    ...(await import("../../server/routes/chat-stream-setup")),
    ...(await import("../../server/routes/chat-handler")),
    ...(await import("../../server/routes/chat-timers")),
    ...(await import("../../server/routes/chat-finalize")),
    ...(await import("../../server/routes/chat-failure")),
  };
}, 600_000);

describe("stream half of a chat turn", () => {
  for (const [name, config, steps, extra] of scenarios) {
    test(name, async () => {
      const scenario = { cfg: { cwd: process.cwd(), ...config }, input: input(extra), steps };
      const rust = await rustRun(scenario);
      const saved = [setTimeout, clearTimeout, console.log, console.warn, console.error] as const;
      let id = 0;
      globalThis.setTimeout = ((fn: () => void, ms = 0) => { timers.push({ at: now + Math.max(1, ms), seq: ++seq, id: ++id, fn }); return id; }) as any;
      globalThis.clearTimeout = ((t: number) => { timers = timers.filter((x) => x.id !== t); }) as any;
      globalThis.Date = class extends RealDate {
        constructor(...a: any[]) { if (a.length) super(...(a as [number])); else super(now); }
        static now() { return now; }
      } as DateConstructor;
      console.log = console.warn = console.error = () => {};
      let bun;
      try {
        bun = await bunRun(scenario);
      } finally {
        [globalThis.setTimeout, globalThis.clearTimeout, console.log, console.warn, console.error] = saved;
        globalThis.Date = RealDate;
      }
      expect(rust.log).toEqual(bun.log);
      expect(frames(rust.sse)).toEqual(frames(bun.sse));
    });
  }
});
