/**
 * Bun's `permission.ts`, `topics-tool-response.ts`, `terminal-bridge-messages.ts`
 * and `terminal-session-create.ts` against their Rust translation: the same
 * input, the same answers from every dependency, and then the same response and
 * the same calls in the same order.
 *
 *   cargo build --release --manifest-path native/server-chat-api/Cargo.toml --bin approvals_driver
 *   bun test ./native/server-chat-api/approvals.parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, mock, setSystemTime, test } from "bun:test";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const NOW = 1_767_323_045_000;
setSystemTime(new Date(NOW));
const server = (path: string) => join(import.meta.dir, "../../server", path);
const shared = (path: string) => join(import.meta.dir, "../../shared", path);

// --- the script every fake answers from, and the log of what was asked ---
type Script = Record<string, unknown[]>;
let script: Script = {};
let log: unknown[][] = [];
/** `undefined` leaves a JSON object, as it leaves a frame on the wire. */
const record = (name: string, ...args: unknown[]) => void log.push(JSON.parse(JSON.stringify([name, ...args])));
const answer = (name: string): any => {
  const queue = script[name];
  if (!queue || queue.length === 0) return null;
  return structuredClone(queue.length > 1 ? queue.shift() : queue[0]);
};
const call = (name: string, ...args: unknown[]): any => (record(name, ...args), answer(name));
class Waited extends Error { constructor(message: string, readonly code: string) { super(message); } }
const thrown = (value: any): any => {
  if (value && typeof value === "object" && "$throw" in value) throw new Waited(value.$throw, value.code ?? "");
  return value;
};
const fn = (name: string) => (...args: unknown[]) => call(name, ...args);
const eff = (name: string) => (...args: unknown[]) => record(name, ...args);

// --- the dependencies of the two approval routes ---
let unclaimed: Array<(late: Record<string, string>) => void> = [];
mock.module(server("lib/ask-user-bridge.ts"), () => ({
  ASK_LEG_MS: 5,
  ASK_NOT_CURRENT_LINE: "not current",
  AskWaitError: Waited,
  beginAsk: eff("beginAsk"),
  endAsk: eff("endAsk"),
  forgetBufferedAnswer: eff("forgetBufferedAnswer"),
  waitForAnswer: async (sk: string, o: any) => thrown(call("waitForAnswer", sk, o.timeoutMs ?? null, o.questions)),
  askStillPolled: fn("askStillPolled"),
  hasPendingAsk: fn("hasPendingAsk"),
  openAskIdentity: fn("openAskIdentity"),
  deliverAnswer: (sk: string, answers: unknown, o?: any) => {
    record("deliverAnswer", sk, answers, { toolCallId: o?.toolCallId, questions: o?.questions });
    if (o?.onUnclaimed) unclaimed.push(o.onUnclaimed);
  },
}));
mock.module(server("lib/question-outlives-asker.ts"), () => ({
  answerRecordedOnRow: (rows: unknown, q: unknown) => call("answerRecordedOnRow", rows, q),
  questionTexts: fn("questionTexts"),
  storedToolCall: (rows: unknown, id: string) => call("storedToolCall", rows, id),
  routeAnswer: fn("routeAnswer"),
  liveQuestionCallId: (rows: unknown, q: unknown) => call("liveQuestionCallId", rows, q),
  answerAsNextMessage: fn("answerAsNextMessage"),
}));
mock.module(server("services/tasks.ts"), () => ({
  createTaskService: () => ({
    addComment: (c: unknown) => thrown(call("addComment", c)),
    get: (id: string, o: unknown) => ({ task: thrown(call("getTask", id, o)) }),
  }),
}));
mock.module(server("services/board-ask-routing.ts"), () => ({
  ENDED_LINE: "ended",
  routeAskToTaskThread: (deps: any, a: { sessionKey: string; questions: unknown }) => {
    const routed = thrown(call("routeAskToTaskThread", a.sessionKey, a.questions));
    if (routed?.comment) record("commented", deps.comment(routed.comment));
    return routed;
  },
  clearRoutedAsk: eff("clearRoutedAsk"),
  closeRoutedAsk: (_deps: unknown, id: string) => record("closeRoutedAsk", id),
}));
mock.module(server("lib/subagent-tool-policy.ts"), () => ({ spawnedChildOf: (_db: unknown, sk: string) => call("spawnedChildOf", sk) }));
mock.module(server("lib/outbound-gate.ts"), () => ({
  outboundHoldOfSession: fn("outboundHoldOfSession"),
  answersConfirm: fn("answersConfirm"),
  isOutboundConfirmationTool: (name?: string) => call("isOutboundConfirmationTool", name ?? ""),
}));
mock.module(server("lib/permission-bridge.ts"), () => ({
  PermissionWaitError: Waited,
  beginPermission: (sk: string, id: string, _a: unknown, _b: unknown, label: string) => call("beginPermission", sk, id, label),
  waitForDecision: async (sk: string, id: string, o: any) => thrown(call("waitForDecision", sk, id, o.timeoutMs ?? null)),
  deliverDecision: eff("deliverDecision"),
  resolvePendingPermission: fn("resolvePendingPermission"),
  aliasPermission: eff("aliasPermission"),
  cancelPermission: eff("cancelPermission"),
  allowPendingPermissions: (sk: string) => call("allowPendingPermissions", sk) ?? [],
  takeBufferedDecision: (sk: string, id: string) => call("takeBufferedDecision", sk, id) ?? undefined,
  permissionAgeMs: fn("permissionAgeMs"),
}));
mock.module(server("lib/tool-grants.ts"), () => ({
  decideGrantForTool: fn("decideGrantForTool"),
  addToolGrant: (pattern: string, sk?: string) => call("addToolGrant", pattern, sk ?? null),
  listToolGrants: fn("listToolGrants"),
  removeToolGrant: fn("removeToolGrant"),
}));
mock.module(server("lib/permission-paint.ts"), () => ({
  decidePermissionPaint: (row: unknown, id: string, name: string) => call("decidePermissionPaint", row ?? null, id, name),
  toolNameOnRow: fn("toolNameOnRow"),
}));
mock.module(shared("permission-decision.ts"), () => ({
  isPermissionDecision: (v: unknown) => ["allow", "allow_always", "deny", "allow_free"].includes(v as string),
  cliDecisionFor: (d: string) => (d === "allow_free" ? "allow" : d),
  decisionFreesSession: (d: string) => d === "allow_free",
}));
mock.module(server("lib/session-free-mode.ts"), () => ({
  sessionIsFree: (level?: string) => call("sessionIsFree", level ?? null),
  switchSessionToFree: (_deps: unknown, sk: string) => call("switchSessionToFree", sk),
}));
mock.module(server("lib/message-author.ts"), () => ({ etichettaAutore: () => call("etichettaAutore") }));
mock.module(server("db/activity-log.ts"), () => ({ logActivity: eff("logActivity") }));
mock.module(shared("message-blob.ts"), () => ({ decodeCol: (v: unknown) => v ?? null }));
mock.module(server("lib/ask-answer-routing.ts"), () => ({
  recentActiveRows: (_ctx: unknown, sk: string, limit?: number) => thrown(call("recentActiveRows", sk, limit ?? null)) ?? [],
  rowCarryingTool: (rows: unknown, id: string) => call("rowCarryingTool", rows, id),
  rowCarryingAsk: (rows: unknown, id: string) => call("rowCarryingAsk", rows, id),
}));
mock.module(server("lib/turn-body-flush.ts"), () => ({ flushTurnBody: eff("flushTurnBody"), patchLiveTool: eff("patchLiveTool") }));
mock.module(server("lib/person-signature.ts"), () => ({
  isVerifiedPerson: async () => call("isVerifiedPerson") === true,
  isPersonByInterface: () => call("isPersonByInterface") === true,
  personOnlyBody: fn("personOnlyBody"),
}));
mock.module(server("services/global-orchestrator-session.ts"), () => ({
  isGlobalOrchestratorSession: (_db: unknown, sk: string) => call("isGlobalOrchestratorSession", sk),
}));
mock.module(server("lib/outbound-mail-ledger.ts"), () => ({ answerMailFromChat: fn("answerMailFromChat") }));
mock.module(server("lib/owed-answers.ts"), () => ({ markAnswerOwed: (_db: unknown, o: unknown) => record("markAnswerOwed", o) }));
mock.module(server("lib/plan-approval.ts"), () => ({ isPlanApprovalAnswer: fn("isPlanApprovalAnswer") }));
mock.module(server("services/saving-hold.ts"), () => ({
  getSavingHold: () => ({
    owns: (sk: string, id: string) => call("savingOwns", sk, id) === true,
    answer: (sk: string, id: string, a: unknown) => call("savingAnswer", sk, id, a),
  }),
}));
mock.module(server("lib/chat-card-approval.ts"), () => ({
  cleanApproveTaskIds: (ids: unknown) => call("cleanApproveTaskIds", ids) ?? [],
  approvalsInAnswer: (args: unknown, answers: unknown) => call("approvalsInAnswer", args ?? null, answers) ?? [],
  approvalComment: (a: unknown, name?: string) => call("approvalComment", a, name ?? null),
}));
mock.module(server("providers/index.ts"), () => ({}));

// --- the dependencies of the two terminal files ---
const socket = (id: number) => ({
  data: id,
  send: (data: unknown, compress: boolean) => { if (call("send", id, data, compress) !== true) throw new Error("gone"); },
  close: (code: number, reason: string) => record("close", id, code, reason),
});
const sessions = {
  get: (id: string) => call("sessionsGet", id) ?? undefined,
  set: (_id: string, s: unknown) => record("sessionsSet", s),
  delete: (id: string) => record("sessionsDelete", id),
  has: (id: string) => answer("sessionsGet") !== null && !!id,
  values: () => call("sessionsValues") ?? [],
};
mock.module(server("routes/terminal-state.ts"), () => ({
  sessions,
  sessionSockets: {
    get: (id: string) => {
      const ids: number[] | null = call("sockets", id);
      if (!ids) return undefined;
      const set: any = ids.map(socket);
      set.delete = (ws: { data: number }) => record("dropSocket", id, ws.data);
      return set;
    },
    set: () => {},
    delete: (id: string) => record("dropSockets", id),
  },
  parkedByServer: { delete: (id: string) => call("parkedDelete", id) === true },
  reloadingSessionIds: { has: (id: string) => call("isReloading", id) === true },
}));
mock.module(shared("terminal-messages.ts"), () => ({
  TERMINAL_WS_CLOSE_DORMANT: 4001,
  encodeExitReason: (verdict: string, code: unknown) => `${verdict}:${JSON.stringify(code)}`,
}));
mock.module(server("db.ts"), () => ({
  getDatabase: () => ({
    run: (sql: string, params: unknown[]) => {
      const name = sql.includes("INSERT") ? "insertSession" : sql.includes("claude_session_id = ?") ? "updateResumePointer" : "updateAutoName";
      thrown(call(name, params));
    },
  }),
}));
mock.module(server("lib/ws-compression.ts"), () => ({
  shouldCompressFrame: (...a: unknown[]) => call("shouldCompressFrame", ...a) === true,
  socketMayCompress: (...a: unknown[]) => call("socketMayCompress", ...a) === true,
}));
mock.module(server("pty-bridge-platform.mjs"), () => ({
  guiSessionName: () => "Aqua",
  bridgeOutsideGuiSession: (s: unknown) => call("bridgeOutsideGuiSession", s ?? null),
}));
mock.module(server("lib/pty-activity.ts"), () => ({
  classifyFrame: (prev: unknown, data: unknown) => call("classifyFrame", prev ?? null, data),
  countsAsActivity: (...a: unknown[]) => call("countsAsActivity", ...a) === true,
  isInputEcho: (...a: unknown[]) => call("isInputEcho", ...a) === true,
  isResizeRepaint: (...a: unknown[]) => call("isResizeRepaint", ...a) === true,
}));
mock.module(server("lib/terminal-kill.ts"), () => ({ recordedExitCode: (c: unknown, p: boolean) => call("recordedExitCode", c ?? null, p) }));
mock.module(server("lib/terminal-guards.ts"), () => ({ settleExitedSessionRow: (_db: unknown, o: unknown) => record("settleExitedSessionRow", o) }));
mock.module(server("providers/claude-code.ts"), () => ({
  cleanupMcpConfigForSession: eff("cleanupMcpConfigForSession"),
  writeMcpConfigForSession: (id: string) => thrown(call("writeMcpConfigForSession", id)),
}));
mock.module(server("lib/subagent-runtime.ts"), () => ({ reportChildEnd: (s: any, code: unknown, how: string) => record("reportChildEnd", s.id, code, how) }));
mock.module(server("attention/terminal-turns.ts"), () => ({ terminalExited: eff("terminalExited") }));
const readMap = (get: string, set?: string) => ({
  get: (id: string) => call(get, id) ?? undefined,
  set: (id: string, v: unknown) => set && record(set, id, v),
});
mock.module(server("routes/terminal-activity.ts"), () => ({
  awaitingBaselineFrame: { delete: (id: string) => call("takeBaselineFrame", id) === true },
  clearTerminalActivity: eff("clearTerminalActivity"),
  lastInputAt: readMap("lastInputAt"),
  lastResizeAt: readMap("lastResizeAt"),
  lastVisibleSig: readMap("lastVisibleSig", "setLastVisibleSig"),
  markTerminalActivity: eff("markTerminalActivity"),
}));
let onBridge: (msg: unknown) => void;
mock.module(server("routes/terminal-bridge-socket.ts"), () => ({
  disarmBridgeRecycle: eff("disarmBridgeRecycle"),
  noteBridgePong: eff("noteBridgePong"),
  pendingBufferRequests: {
    get: (id: string) => [(data: Uint8Array) => record("bufferCallbacks", id, Array.from(data))],
    delete: () => {},
  },
  recycleBridge: eff("recycleBridge"),
  setActiveBridgeImplementation: eff("setActiveBridgeImplementation"),
  setBridgeMessageHandler: (h: (msg: unknown) => void) => { onBridge = h; },
}));
mock.module(server("routes/terminal-bridge-send.ts"), () => ({
  pendingCreates: {
    settle: eff("pendingSettle"),
    has: (id: string) => call("pendingHas", id) === true,
    fail: (id: string, e: Error) => record("pendingFail", id, e.message),
    failAll: (e: Error) => record("pendingFailAll", e.message),
    wait: async () => { await null; return thrown(answer("createPty")) ?? undefined; },
    cancel: () => {},
  },
  sendToBridge: (message: unknown) => record("createPty", message),
}));
mock.module(server("routes/terminal-bridge-roster.ts"), () => ({ handleListResponse: eff("handleListResponse") }));
mock.module(server("routes/terminal-registry.ts"), () => ({
  cascadeKillChildren: eff("cascadeKillChildren"),
  orphanedForTest: { delete: (id: string) => call("orphanedDelete", id) === true },
}));
mock.module(server("routes/terminal-shared.ts"), () => ({
  broadcastTerminalSessions: eff("broadcastTerminalSessions"),
  _tracker: {
    notePtyActivity: eff("notePtyActivity"),
    noteDormant: eff("noteDormant"),
    notePtyCrash: eff("notePtyCrash"),
    dropTerminalSession: eff("dropTerminalSession"),
    registerTerminalSession: eff("registerTerminalSession"),
  },
}));
mock.module(server("lib/low-priority.ts"), () => ({
  isAgentWorkspace: (cwd: string, parent: string | undefined, home: string) =>
    call("isAgentWorkspace", cwd, parent ?? null, home === homedir() ? "/home/fake" : home),
  lowerPriority: eff("lowerPriority"),
}));
mock.module(server("utils/path-env.ts"), () => ({ augmentPath: () => "/augmented/bin", realHome: () => "/home/real" }));
for (const [file, name] of [["codex-bin", "resolveCodexBin"], ["claude-bin", "resolveClaudeBin"], ["kimi-bin", "resolveKimiBin"], ["muse-bin", "resolveMuseBin"]] as const) {
  mock.module(server(`lib/${file}.ts`), () => ({ [name]: () => call(name) }));
}
mock.module(server("routes/claude-pane-args.ts"), () => ({ claudePaneArgs: (i: unknown) => call("claudePaneArgs", i) }));
mock.module(server("lib/codex-session.ts"), () => ({
  discoverCodexSessionId: fn("discoverCodexSessionId"),
  codexRolloutExists: fn("codexRolloutExists"),
  codexRolloutPath: fn("codexRolloutPath"),
}));
mock.module(server("lib/codex-transcript-title.ts"), () => ({ deriveCodexSessionTitle: fn("deriveCodexSessionTitle") }));
mock.module(server("lib/opencode-session.ts"), () => ({
  discoverOpencodeSessionId: fn("discoverOpencodeSessionId"),
  deriveOpencodeSessionTitle: fn("deriveOpencodeSessionTitle"),
}));
mock.module(server("lib/claude-transcript-path.ts"), () => ({ claudeTranscriptPath: fn("claudeTranscriptPath") }));
mock.module(server("lib/transcript-keeper.ts"), () => ({ restoreSweptTranscript: (_db: unknown, ...a: unknown[]) => record("restoreSweptTranscript", ...a) }));
mock.module(server("lib/subagent-store.ts"), () => ({
  getSubagent: (_db: unknown, id: string) => call("getSubagent", id),
  setSubagentState: (_db: unknown, id: string, state: string) => record("setSubagentState", id, state),
}));
mock.module(server("lib/claude-transcript-title.ts"), () => ({ deriveClaudeSessionTitle: fn("deriveClaudeSessionTitle") }));
mock.module(server("lib/topics-agent-prompt.ts"), () => ({
  resolveClaudeEffort: (topic: unknown) => call("resolveClaudeEffort", topic),
  resolveCodexReasoningEffort: () => call("resolveCodexReasoningEffort"),
  topicEffortFor: (_db: unknown, topicId?: string) => topicId ?? null,
}));

const { createPermissionRouter, permissionLabel } = await import("../../server/routes/permission.ts");
const { createToolResponseRoutes } = await import("../../server/routes/topics-tool-response.ts");
const create = await import("../../server/routes/terminal-session-create.ts");
await import("../../server/routes/terminal-bridge-messages.ts");

// --- the Bun side ---
const matchRoute = (pathname: string, pattern: string) => {
  const want = pattern.split("/"), got = pathname.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i]!.startsWith(":")) params[want[i]!.slice(1)] = decodeURIComponent(got[i]!);
    else if (want[i] !== got[i]) return null;
  }
  return params;
};
const ctx: any = {
  db: { transaction: (f: () => void) => f },
  json: (data: unknown, status = 200) => Response.json(data, { status }),
  errorResponse: (status: number, error: string) => Response.json({ error }, { status }),
  readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
  matchRoute,
  broadcastToAll: eff("broadcastToAll"),
  getTopicBySessionKey: (sk: string) => call("getTopicBySessionKey", sk) ?? undefined,
  saveSingleTopic: () => {},
  updateToolCallFields: (sk: string, id: string, patch: any, o: unknown) =>
    record("updateToolCallFields", sk, id, "permissionOutcome" in patch && patch.permissionOutcome === undefined ? { ...patch, permissionOutcome: null } : patch, o),
  isStreaming: (sk: string) => call("isStreaming", sk) ?? undefined,
  isPathAllowed: (p: string) => call("isPathAllowed", p) === true,
  approvableCards: (sk: string, ids: string[]) => call("approvableCards", sk, ids),
  approveCardAsPerson: async (r: unknown) => thrown(call("approveCardAsPerson", r)),
};
const relay: any = { enqueue: eff("enqueue") };
const provider = (topic: unknown) => {
  const next = () => script.resolveProvider?.[0] as any;
  return {
    get name() { return next()?.name; },
    get connected() { record("resolveProvider", topic ?? null); return next()?.connected === true; },
    get resumeWithToolResponse() {
      return next()?.canResume ? async (...a: unknown[]) => void thrown(call("resumeWithToolResponse", ...a)) : undefined;
    },
    clearPendingInput: eff("clearPendingInput"),
  };
};
const permissionRouter = createPermissionRouter(ctx);
const toolRouter = createToolResponseRoutes(ctx, { resolveProvider: provider as any, answerRelay: relay });

const answered = async (res: Response | null) => res && { status: res.status, body: await res.json() };

async function bun(op: string, input: any): Promise<unknown> {
  const request = (path: string, method: string) => {
    const url = new URL(path, "http://bun");
    const body = input.body === undefined || method === "GET" ? undefined : JSON.stringify(input.body);
    return [new Request(url, { method, body }), url, url.pathname, method] as const;
  };
  if (op === "label") return permissionLabel(input.toolName, input.input);
  if (op === "permission") {
    try { return await answered(await permissionRouter(...request(input.path, input.method))); } catch { return "threw"; }
  }
  if (op === "approvable") {
    const query = new URLSearchParams();
    if (input.sessionKey !== undefined) query.set("sessionKey", input.sessionKey);
    if (input.ids !== undefined) query.set("ids", input.ids);
    return answered(await toolRouter(...request(`/api/chat/approvable-cards?${query}`, "GET")));
  }
  if (op === "toolResponse") {
    unclaimed = [];
    const reply = await answered(await toolRouter(...request("/api/chat/tool-response", "POST")));
    if (input.unclaimed) for (const run of unclaimed) run({ late: "answer" });
    return reply;
  }
  if (op === "bridge") {
    for (const message of input.messages) onBridge(message);
    return null;
  }
  if (op === "autoName") {
    if (input.kind === "claude") create.autoNameClaudeSession(input.id, input.transcript);
    else if (input.kind === "codex") create.autoNameCodexSession(input.id);
    else create.autoNameOpencodeSession(input.id);
    return null;
  }
  const r = input.request;
  const env = { SHELL: process.env.SHELL, TOPICS_SHELL: process.env.TOPICS_SHELL };
  const real = { platform: process.platform, which: Bun.which, uuid: crypto.randomUUID, timeout: globalThis.setTimeout };
  for (const name of ["SHELL", "TOPICS_SHELL"] as const) {
    const value = script[`env:${name}`]?.[0] as string | undefined;
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  Object.defineProperty(process, "platform", { value: script.isWindows?.[0] ? "win32" : "linux", configurable: true });
  (Bun as any).which = (name: string) => (call("which", name) ? name : null);
  crypto.randomUUID = () => "00000000-0000-4000-8000-0000000000aa";
  globalThis.setTimeout = (() => ({ unref() {} })) as any;
  try {
    const session = await create.createSession(
      r.id, r.name ?? "", r.cwd ?? "", r.command, r.cols, r.rows, r.topicId, r.sessionType,
      r.skipPermissions, r.claudeSessionId, r.parentSessionKey, r.nameSource, r.launch,
    );
    return JSON.parse(JSON.stringify({ session }));
  } catch (error) {
    return { error: (error as Error).message };
  } finally {
    for (const [name, value] of Object.entries(env)) value === undefined ? delete process.env[name] : (process.env[name] = value);
    Object.defineProperty(process, "platform", { value: real.platform, configurable: true });
    (Bun as any).which = real.which;
    crypto.randomUUID = real.uuid;
    globalThis.setTimeout = real.timeout;
  }
}

// --- the Rust side ---
const DRIVER = join(import.meta.dir, "target/release", process.platform === "win32" ? "approvals_driver.exe" : "approvals_driver");
const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
const waiting: Array<(line: string) => void> = [];
createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
const rust = (op: string, input: unknown, s: Script) => new Promise<{ result: unknown; calls: unknown[][] }>((done) => {
  waiting.push((line) => done(JSON.parse(line)));
  child.stdin!.write(`${JSON.stringify({ op, input, script: s })}\n`);
});
afterAll(() => { child.stdin!.end(); setSystemTime(); });

/** Calls only one side can see: a property read in Bun, a port method in Rust. */
const UNSEEN = /^(canApproveCards|isWindows|dateMs|env:.*)$/;

async function same(op: string, input: any, s: Script, drop: RegExp | null = null) {
  script = structuredClone(s);
  log = [];
  const result = await bun(op, input);
  const calls = log;
  const got = await rust(op, input, s);
  const seen = (list: unknown[][]) => list.filter((c) => !UNSEEN.test(c[0] as string) && !drop?.test(c[0] as string));
  expect(got.result).toEqual(result as any);
  expect(seen(got.calls)).toEqual(seen(calls));
}

const sk = "topic:aaaa";
const session = (path: string) => `/api/sessions/${encodeURIComponent(sk)}/${path}`;
const questions = [{ question: "  Which one?  ", options: ["a", "b"] }];
const rows = [{ id: "r1", tool_calls: "[]", blocks: null }, { id: "r0", tool_calls: "[1]" }];
const topic = { id: "topic-1", name: "Work", autonomyLevel: "ask" };

const post = (path: string, body: unknown) => ({ method: "POST", path, body });
const permissionCases: Array<[string, any, Script]> = [
  ["ask: coordinator", post(session("ask-user"), {}), { isGlobalOrchestratorSession: [true] }],
  ["ask: sub-agent", post(session("ask-user"), { questions }), { spawnedChildOf: [true] }],
  ["ask: unattended turn", post(session("ask-user"), { questions }), { isStreaming: [{ unattended: true }] }],
  ["ask: no questions", post(session("ask-user"), { questions: [] }), {}],
  ["ask: unreadable body", post(session("ask-user"), undefined), {}],
  ["ask: answered", post(session("ask-user"), { questions, legMs: 5 }), { recentActiveRows: [rows], questionTexts: [["Which one?"]], waitForAnswer: [{ q: "a" }], getTopicBySessionKey: [topic] }],
  ["ask: answer already on the row", post(session("ask-user"), { questions }), { recentActiveRows: [rows], answerRecordedOnRow: [{ q: "a" }], questionTexts: [["Which one?"]] }],
  ["ask: rows unreadable", post(session("ask-user"), { questions, legMs: 1e9 }), { recentActiveRows: [{ $throw: "no" }], waitForAnswer: [{ $throw: "expired", code: "timeout" }] }],
  ["ask: cancelled with a card", post(session("ask-user"), { questions }), {
    routeAskToTaskThread: [{ created: true, askId: "c1", comment: { taskId: "t", projectId: "p", content: "q?", options: ["a"], sessionKey: sk, media: ["/ok", "/no"] } }],
    isPathAllowed: [true, false], isStreaming: [null, { messageId: "m1" }], addComment: [{ id: "c1" }], getTask: [{ id: "t" }],
    waitForAnswer: [{ $throw: "superseded by a newer question", code: "cancelled" }],
  }],
  ["ask: answered with a card", post(session("ask-user"), { questions }), {
    routeAskToTaskThread: [{ created: true, askId: "c2", comment: { taskId: "t", projectId: "p", content: "q?", options: [] } }],
    addComment: [{ $throw: "no thread" }], waitForAnswer: [{ q: "b" }],
  }],
  ["ask: routing throws", post(session("ask-user"), { questions }), { routeAskToTaskThread: [{ $throw: "db" }], waitForAnswer: [{ q: "a" }] }],
  ["ask: send confirmation holds", post(session("ask-user"), { questions, legMs: 100 }), { outboundHoldOfSession: ["mail"] .map(Boolean) }],
  ["ask: card held by this session", post(session("ask-user"), { questions, legMs: 100 }), { routeAskToTaskThread: [{ busy: { sessionKey: sk } }] }],
  ["permission: missing fields", post(session("permission"), { toolName: "Bash" }), {}],
  ["permission: decided between legs", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), { takeBufferedDecision: ["allow_always"] }],
  ["permission: granted", post(session("permission"), { toolName: "mcp__topics__x", toolUseId: "t1" }), { decideGrantForTool: ["allow"] }],
  ["permission: free session", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), { sessionIsFree: [true], getTopicBySessionKey: [topic] }],
  ["permission: unattended", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), { isStreaming: [{ unattended: true }] }],
  ["permission: expired", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), { beginPermission: [false] }],
  ["permission: painted and decided", post(session("permission"), { toolName: "Bash", toolUseId: "t1", input: { command: " ls\n-a " } }), {
    beginPermission: [true], recentActiveRows: [rows], rowCarryingTool: ["r1"], getTopicBySessionKey: [topic],
    decidePermissionPaint: [{ targetId: "t1", aliasTo: null, alreadyPainted: false }], waitForDecision: ["deny"],
  }],
  ["permission: painted by name", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), {
    beginPermission: [true], recentActiveRows: [rows], decidePermissionPaint: [{ targetId: "row-t", aliasTo: "row-t", alreadyPainted: false }],
    waitForDecision: [{ $throw: "expired", code: "timeout" }],
  }],
  ["permission: already on screen", post(session("permission"), { toolName: "Bash", toolUseId: "t1", legMs: 200 }), {
    beginPermission: [true], recentActiveRows: [rows], rowCarryingTool: ["r0"], decidePermissionPaint: [{ targetId: "t1", alreadyPainted: true }],
    waitForDecision: [{ $throw: "turn aborted", code: "cancelled" }],
  }],
  ["permission: nobody announced, within grace", post(session("permission"), { toolName: "Bash", toolUseId: "t1", legMs: 30000 }), {
    beginPermission: [true], recentActiveRows: [[]], decidePermissionPaint: [{ targetId: "t1" }], permissionAgeMs: [14000], waitForDecision: [{ $throw: "e", code: "timeout" }],
  }],
  ["permission: nobody announced, refused", post(session("permission"), { toolName: "Bash", toolUseId: "t1" }), {
    beginPermission: [true], recentActiveRows: [{ $throw: "x" }], decidePermissionPaint: [{ targetId: "t1" }], permissionAgeMs: [20000],
  }],
  ["response: no id", post(session("permission-response"), {}), {}],
  ["response: unknown decision", post(session("permission-response"), { toolCallId: "t", decision: "yes" }), {}],
  ["response: standing grant, not the person", post(session("permission-response"), { toolCallId: "t", decision: "allow_always" }), { personOnlyBody: [{ error: "person", message: "m" }] }],
  ["response: nothing open", post(session("permission-response"), { toolCallId: "t", decision: "allow" }), {}],
  ["response: deny", post(session("permission-response"), { toolCallId: "t", decision: "deny" }), {
    resolvePendingPermission: ["open"], recentActiveRows: [rows], rowCarryingTool: ["r0"], getTopicBySessionKey: [topic],
  }],
  ["response: allow always", post(session("permission-response"), { toolCallId: "t", decision: "allow_always" }), {
    isVerifiedPerson: [true], resolvePendingPermission: ["open"], recentActiveRows: [rows], rowCarryingTool: ["r1"], toolNameOnRow: ["Bash"], addToolGrant: [true],
  }],
  ["response: free", post(session("permission-response"), { toolCallId: "t", decision: "allow_free" }), {
    isVerifiedPerson: [true], resolvePendingPermission: ["open"], recentActiveRows: [rows], rowCarryingTool: ["r1"], getTopicBySessionKey: [topic],
    switchSessionToFree: [{ previous: "ask", topic }], etichettaAutore: ["someone"], allowPendingPermissions: [[{ toolUseId: "u2", rowIds: ["u3"] }]],
  }],
  ["response: free without a topic", post(session("permission-response"), { toolCallId: "t", decision: "allow_free" }), { isVerifiedPerson: [true], resolvePendingPermission: ["open"] }],
  ["grants: list", { method: "GET", path: "/api/tool-grants" }, { listToolGrants: [[{ pattern: "Bash" }]] }],
  ["grants: not the person", post("/api/tool-grants", { pattern: "Bash" }), { personOnlyBody: [{ error: "person" }] }],
  ["grants: empty", post("/api/tool-grants", { pattern: "  " }), { isVerifiedPerson: [true] }],
  ["grants: bare star", post("/api/tool-grants", { pattern: "*" }), { isVerifiedPerson: [true], addToolGrant: [false] }],
  ["grants: added", post("/api/tool-grants", { pattern: " Bash " }), { isVerifiedPerson: [true], addToolGrant: [true], listToolGrants: [[]] }],
  ["grants: removed, escaped twice", { method: "DELETE", path: "/api/tool-grants/mcp__a__%252A" }, { removeToolGrant: [true], listToolGrants: [[]] }],
  ["grants: broken escape", { method: "DELETE", path: "/api/tool-grants/%25" }, {}],
  ["another path", { method: "GET", path: "/api/tool-grant" }, {}],
  ["another method", { method: "GET", path: "/api/sessions/a/permission" }, {}],
];

describe("permission.ts", () => {
  for (const [name, input, s] of permissionCases) test(name, () => same("permission", input, s));
  test("labels", async () => {
    for (const [toolName, input] of [["Bash", { command: "  npm publish \n x" }], ["Bash", { command: "   " }], ["Bash", null], ["mcp__topics__ask", { command: "x" }], ["Bash", { command: "é".repeat(130) }]] as const) {
      await same("label", { toolName, input }, {});
    }
  });
});

const tool = (response: unknown, extra: object = {}) => ({ method: "POST", body: { sessionKey: sk, toolCallId: "tc", response }, ...extra });
const answersTo = { kind: "questions", answers: { "Which?": "a", "2": "b" }, metadata: { n: 1 } };
const carried = { recentActiveRows: [rows], rowCarryingTool: ["r1"], askStillPolled: [true], getTopicBySessionKey: [topic] };
const asked = { name: "ask_user_question", args: { questions } };
const toolCases: Array<[string, any, Script]> = [
  ["missing fields", { method: "POST", body: { sessionKey: sk } }, {}],
  ["unreadable body", { method: "POST" }, {}],
  ["kind not a string", tool({ kind: 3 }), {}],
  ["coordinator", tool(answersTo), { isGlobalOrchestratorSession: [true] }],
  ["saving hold", tool(answersTo), { savingOwns: [true], savingAnswer: ["proceed"] }],
  ["saving hold, neither button", tool({ kind: "questions" }), { savingOwns: [true] }],
  ["agent confirming a send", tool(answersTo), { ...carried, answersConfirm: [true], storedToolCall: [{ name: "send_mail" }], isOutboundConfirmationTool: [true], personOnlyBody: [{ error: "person" }] }],
  ["held send, no row", tool(answersTo), { recentActiveRows: [[]], answersConfirm: [true], outboundHoldOfSession: [true], personOnlyBody: [{ error: "person" }] }],
  ...(["empty", "settled", "mismatch", "answered"] as const).map((verdict): [string, any, Script] => [
    `register: ${verdict}`, tool(answersTo), { ...carried, askStillPolled: [false], answerMailFromChat: [verdict] },
  ]),
  ["register: no text", tool({ kind: "questions", answers: { q: 1 } }), { ...carried, askStillPolled: [false], answerMailFromChat: ["none"], resolveProvider: [{ name: "p", connected: false, canResume: false }] }],
  ["ask: not current", tool(answersTo), { ...carried, hasPendingAsk: [true], routeAnswer: ["not-current"], openAskIdentity: [{ questions }] }],
  ["ask: live, then nobody collects", tool(answersTo, { unclaimed: true }), {
    ...carried, rowCarryingAsk: ["r1"], storedToolCall: [asked], routeAnswer: ["live"], openAskIdentity: [{ toolCallId: "tc", questions }],
    questionTexts: [["Which?"]], answerAsNextMessage: ["quoted"],
  }],
  ["ask: as a message, with cards", tool(answersTo), {
    ...carried, rowCarryingAsk: ["r1"], storedToolCall: [asked], routeAnswer: ["message"], openAskIdentity: [{ questions }], liveQuestionCallId: ["other"],
    questionTexts: [["Which?"]], answerAsNextMessage: ["quoted"], isPersonByInterface: [true], approvalsInAnswer: [[{ taskId: "a" }, { taskId: "b" }]],
    approvalComment: ["ok"], approveCardAsPerson: [{ taskId: "a", outcome: "approved" }, { $throw: "held by a check" }],
  }],
  ["ask: as a message, no row", tool(answersTo), { recentActiveRows: [[]], hasPendingAsk: [true], routeAnswer: ["message"], answerAsNextMessage: ["quoted"] }],
  ["ask: agent answers, no approval", tool(answersTo), { ...carried, rowCarryingAsk: ["r1"], storedToolCall: [asked], routeAnswer: ["live"] }],
  ["question outside the short window", tool(answersTo), { recentActiveRows: [[], rows], hasPendingAsk: [true], routeAnswer: ["live"] }],
  ["plan approval", tool(answersTo), { ...carried, isPlanApprovalAnswer: [true] }],
  ["provider offline", tool({ kind: "raw", text: 1 }), { ...carried, resolveProvider: [{ name: "p", connected: false, canResume: true }] }],
  ["provider cannot resume", tool({ kind: "raw" }), { ...carried, resolveProvider: [{ name: "p", connected: true, canResume: false }] }],
  ...([{ kind: "questions", answers: { q: "a" } }, { kind: "elicitation", value: { a: 1 } }, { kind: "raw", text: ["a", { b: 1 }] }, { kind: "raw", text: null }, { kind: "other" }]).map((response, i): [string, any, Script] => [
    `resume ${response.kind} ${i}`, tool(response), { ...carried, resolveProvider: [{ name: "p", connected: true, canResume: true }] },
  ]),
  ["resume: no pending input", tool({ kind: "raw", text: "x" }), { ...carried, resolveProvider: [{ name: "p", connected: true, canResume: true }], resumeWithToolResponse: [{ $throw: "No Pending Input for tc" }] }],
  ["resume: rejected", tool({ kind: "raw", text: "x" }), { recentActiveRows: [{ $throw: "db" }], resolveProvider: [{ name: "p", connected: true, canResume: true }], resumeWithToolResponse: [{ $throw: "process dead" }] }],
];

describe("topics-tool-response.ts", () => {
  for (const [name, input, s] of toolCases) test(name, () => same("toolResponse", input, s));
  test("approvable cards", async () => {
    await same("approvable", { sessionKey: sk, ids: "a,b" }, { cleanApproveTaskIds: [["a", "b"]], approvableCards: [[{ taskId: "a" }]] });
    await same("approvable", { ids: "" }, { cleanApproveTaskIds: [[]] });
  });
});

const pane = (over: object = {}) => ({ id: "s1", createdAt: new Date(NOW - 60_000).toISOString(), type: "claude-code", claudeSessionId: "c1", name: "n", ...over });
const exit = { type: "exit", id: "s1", exitCode: 0 };
const exitScript = (p: object | null, at = NOW - 60_000): Script => ({ sessionsGet: [p && { ...p, createdAt: new Date(at).toISOString() }], dateMs: [at], sockets: [[1, 2]], recordedExitCode: [0] });
const bridgeCases: Array<[string, unknown[], Script]> = [
  ["created and errors", [{ type: "created", id: "a", pid: 3 }, { type: "error", id: "a", error: "boom" }, { type: "error", code: "exists" }, { type: "error", error: "" }, { type: "error", error: { a: 1 } }], { pendingHas: [true] }],
  ["data: unknown pane", [{ type: "data", id: "x", data: "hi" }], {}],
  ["data: activity and sockets", [{ type: "data", id: "s1", data: "héllo 🎉" }], {
    sessionsGet: [pane()], classifyFrame: [{ cosmetic: false, sig: "s" }], lastInputAt: [NOW - 5], countsAsActivity: [true], sockets: [[1, 2]], send: [true, false], shouldCompressFrame: [true],
  }],
  ["data: cosmetic on a shell", [{ type: "data", id: "s1", data: "x" }], { sessionsGet: [pane({ type: "shell" })], classifyFrame: [{ cosmetic: true, sig: null }], lastResizeAt: [NOW - 1] }],
  ["exit: orphaned", [exit], { orphanedDelete: [true] }],
  ["exit: dormant", [exit], exitScript(pane())],
  ["exit: reloading", [exit], { ...exitScript(pane()), isReloading: [true], parkedDelete: [true] }],
  ["exit: failed launch", [{ type: "exit", id: "s1", exitCode: 2 }], exitScript(pane(), NOW - 100)],
  ["exit: failed launch without a code", [{ type: "exit", id: "s1" }], exitScript(pane(), NOW - 100)],
  ["exit: shell", [exit], exitScript(pane({ type: "shell", claudeSessionId: undefined }))],
  ["exit: unknown pane", [exit], exitScript(null)],
  ["list and buffer", [{ type: "list", sessions: [{ id: "a" }] }, { type: "list" }, { type: "buffer", id: "a", data: "aGVsbG8h" }, { type: "buffer", id: "a", data: "a-_ b=zz" }, { type: "buffer", id: "a" }, { type: "nothing" }], {}],
  ["pong", [{ type: "pong", implementation: "rust", session: "Aqua" }, { type: "pong", implementation: "perl" }], { bridgeOutsideGuiSession: [false, true] }],
];

describe("terminal-bridge-messages.ts", () => {
  for (const [name, messages, s] of bridgeCases) test(name, () => same("bridge", { messages }, s));
});

const made = (request: object) => ({ request: { id: "s1", name: "Shell", cwd: "/work/repo/", ...request } });
const spawned: Script = { createPty: [42], which: [true], claudePaneArgs: [["--x"]], isAgentWorkspace: [true] };
const createCases: Array<[string, any, Script]> = [
  ["shell, default name", made({ sessionType: "shell" }), { ...spawned, "env:SHELL": ["/bin/bash"] }],
  ["shell without SHELL", made({ sessionType: "shell", cwd: "/" }), spawned],
  ["shell with a command", made({ sessionType: "shell", command: "npm  run dev", nameSource: "user", topicId: "t", skipPermissions: false, cols: 80, rows: 24 }), spawned],
  ["windows shell", made({ sessionType: "shell" }), { ...spawned, isWindows: [true] }],
  ["claude, new", made({ sessionType: "claude-code", topicId: "t1" }), { ...spawned, resolveClaudeBin: ["/bin/claude"], writeMcpConfigForSession: [{ path: "/m", strict: true }] }],
  ["claude team, resumed, bridge config fails", made({ sessionType: "claude-code-team", claudeSessionId: "c9" }), { ...spawned, writeMcpConfigForSession: [{ $throw: "disk" }] }],
  ["sub-agent relaunched", made({ sessionType: "claude-code", parentSessionKey: "topic:p" }), { ...spawned, getSubagent: [{ model: "m", agentType: "a", effort: "high", state: "ended" }] }],
  ["claude missing", made({ sessionType: "claude-code" }), {}],
  ["codex missing", made({ sessionType: "codex" }), {}],
  ["opencode missing", made({ sessionType: "opencode" }), { "env:SHELL": ["zsh"] }],
  ["codex resumed", made({ sessionType: "codex", claudeSessionId: "r1" }), { ...spawned, resolveCodexBin: ["/x/codex"], codexRolloutExists: [true], resolveCodexReasoningEffort: ["high"] }],
  ["kimi", made({ sessionType: "kimi-code" }), spawned],
  ["muse", made({ sessionType: "muse" }), spawned],
  ["bridge refuses", made({ sessionType: "shell" }), { createPty: [{ $throw: "no pty" }] }],
  ["row not persisted", made({ sessionType: "shell" }), { ...spawned, insertSession: [{ $throw: "constraint" }] }],
];
const named = (over: object) => ({ id: "s1", cwd: "/w", createdAt: new Date(NOW).toISOString(), nameSource: "default", name: "old", ...over });
const nameCases: Array<[string, any, Script]> = [
  ["claude, from the transcript path", { kind: "claude", id: "c1", transcript: "/t.jsonl" }, { sessionsValues: [[named({ type: "claude-code", claudeSessionId: "c1" })]], deriveClaudeSessionTitle: ["Title"] }],
  ["claude, blank path, same title", { kind: "claude", id: "c1", transcript: "  " }, { sessionsValues: [[named({ type: "claude-code", claudeSessionId: "c1" })]], claudeTranscriptPath: ["/d"], deriveClaudeSessionTitle: ["old"] }],
  ["claude, renamed by hand", { kind: "claude", id: "c1" }, { sessionsValues: [[named({ type: "claude-code", claudeSessionId: "c1", nameSource: "user" })]] }],
  ["claude, no id", { kind: "claude", id: "" }, {}],
  ["codex", { kind: "codex", id: "r1" }, { sessionsValues: [[named({ type: "codex", claudeSessionId: "r1" })]], codexRolloutPath: ["/r"], deriveCodexSessionTitle: ["Codex title"] }],
  ["codex, no rollout yet", { kind: "codex", id: "r1" }, { sessionsValues: [[named({ type: "codex", claudeSessionId: "r1" })]] }],
  ["opencode, discovers its id", { kind: "opencode", id: "s1" }, { sessionsGet: [named({ type: "opencode" })], dateMs: [NOW], discoverOpencodeSessionId: ["ses_1"], deriveOpencodeSessionTitle: ["T"], updateResumePointer: [{ $throw: "x" }] }],
  ["opencode, not yet", { kind: "opencode", id: "s1" }, { sessionsGet: [named({ type: "opencode" })], dateMs: [NOW] }],
];

describe("terminal-session-create.ts", () => {
  for (const [name, input, s] of createCases) test(name, () => same("create", input, s));
  // Bun renames the object in place, Rust puts it back: `sessionsSet` is only Rust's.
  for (const [name, input, s] of nameCases) test(name, () => same("autoName", input, s, /^sessionsSet$/));
});
