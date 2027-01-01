/**
 * The Rust translation of `permission.ts`, `topics-tool-response.ts`,
 * `terminal-bridge-messages.ts` and `terminal-session-create.ts`, held to what
 * Bun's did with the same input and the same answers from every dependency: the
 * same response and the same calls in the same order
 * (`approvals.parity.cases.json`).
 *
 *   cargo build --release --manifest-path native/server-chat-api/Cargo.toml --bin approvals_driver
 *   bun test ./native/server-chat-api/approvals.parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { recordedCases } from "../recorded";

const cases = recordedCases(import.meta.path);
const NOW = 1_767_323_045_000;
/** What every dependency answers, by name: the same script Bun's fakes read. */
type Script = Record<string, unknown[]>;

// --- the Rust side ---
const DRIVER = join(import.meta.dir, "target/release", process.platform === "win32" ? "approvals_driver.exe" : "approvals_driver");
const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
const waiting: Array<(line: string) => void> = [];
createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
const rust = (op: string, input: unknown, s: Script) => new Promise<{ result: unknown; calls: unknown[][] }>((done) => {
  waiting.push((line) => done(JSON.parse(line)));
  child.stdin!.write(`${JSON.stringify({ op, input, script: s })}\n`);
});
afterAll(() => { child.stdin!.end(); });

/** Calls only one side can see: a property read in Bun, a port method in Rust. */
const UNSEEN = /^(canApproveCards|isWindows|dateMs|env:.*)$/;

async function same(op: string, input: any, s: Script, drop: RegExp | null = null) {
  const got = await rust(op, input, s);
  const seen = (list: unknown[][]) => list.filter((c) => !UNSEEN.test(c[0] as string) && !drop?.test(c[0] as string));
  const want = cases.take<{ result: unknown; calls: unknown[][] }>(op);
  expect(got.result).toEqual(want.result as any);
  expect(seen(got.calls)).toEqual(want.calls);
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
