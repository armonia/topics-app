/**
 * @covers RUSTSRV-05
 * The routes and commands of `chat-around`: the Rust handlers against Bun's, on
 * the same inputs. Collaborators are replaced on both sides by the same `world`,
 * and both sides must call them in the same order with the same arguments.
 * The module mocks are process wide: run this file on its own.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.routes.test.ts
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startDriver } from "./driver";

type Json = any;
const S = resolve(import.meta.dir, "../../server");
let world: Json = {};
let log: Json[] = [];
const call = (name: string, ...args: Json[]): Json => {
  log.push([name, ...args]);
  const keyed = typeof args[0] === "string" ? world[`${name}:${args[0]}`] : undefined;
  const answer = structuredClone(keyed ?? world[name] ?? null);
  if (answer && typeof answer === "object" && "__throw" in answer) throw new Error(answer.__throw);
  return answer;
};
const plain = (v: Json) => JSON.parse(JSON.stringify(v));
const mod = (path: string, exports: Record<string, unknown>) => mock.module(join(S, path), () => exports);

// --- the collaborators of the Bun modules -------------------------------------
mod("services/global-orchestrator-session", {
  isGlobalOrchestratorSession: (_db: Json, k: string) => !!call("orchestratorSession", k),
  isGlobalOrchestratorTopic: (_db: Json, id: string) => !!call("orchestratorTopic", id),
});
mod("lib/topics-agent-prompt", { topicsAgentSystemPrompt: () => call("systemPrompt") });
mod("lib/topics-hook-script", { claudePaneSettings: () => call("paneSettings") });
mod("lib/subagent-launch", { launchArgs: (l: Json) => call("launchArgs", l) });
mod("lib/native-parity", { listSkills: (home: string, cwd: string) => call("nativeSkills", home, cwd) ?? [] });
mod("lib/slash-command-source", {
  listSlashCommandFiles: ({ home, cwd }: Json) => call("commandFiles", home, cwd) ?? [],
  disabledSkillNames: (home: string, cwd: string) => new Set(call("disabledSkills", home, cwd) ?? []),
  engineCommandsFor: (q: Json) => call("engineCommands", q.sessionKey ?? null, q.provider, q.projectPath ?? null),
});
class CodedError extends Error { constructor(m: string, public code?: string) { super(m); } }
mod("lib/session-control-core", {
  switchTopicCore: (_t: Json, id: string) => {
    const r = call("switchTopic", id);
    return r?.__fail ? { ok: false, message: r.__fail, code: r.code } : { ok: true, toTopicId: r };
  },
  createTopicCore: (_t: Json, title: string) => ({ topic: { id: call("createTopic", title) } }),
});
mod("services/project-path-resolver", { scaffoldNewProject: (name: string, o: Json) => call("scaffold", name, o.knownDirs) });
// person key
mod("lib/person-key-code", { sendPersonKeyCode: async () => { const r = call("sendCode"); return r?.error ? { ok: false, ...r } : { ok: true }; } });
const listeners: Record<string, (v: Json) => void> = {};
mod("lib/person-signature", {
  isPairedOwnerDevice: () => !!call("pairedOwner"),
  isVerifiedPerson: async () => !!call("verifiedPerson"),
  personKeyStatus: async () => call("keyStatus") ?? {},
  enrollPersonKey: async (_h: string, key: Json, replace: Json, code: Json) => {
    const r = call("enroll", key ?? null, replace ?? null, code ?? null);
    return r?.error ? { ok: false, ...r } : { ok: true, replaced: !!r?.replaced };
  },
});
mod("lib/person-key-approval", { mayAnnounceEnrollRequest: () => null, consumePersonKeyApproval: () => null, announceEnrollRequest: () => null, approvePersonKey: (f: string) => call("approve", f), onEnrollRequest: (f: (v: Json) => void) => { listeners.enroll = f; } });
mod("lib/person-key-store", { onPersonKeyChange: (f: (v: Json) => void) => { listeners.change = f; }, rootAnchorPath: () => (call("rootAnchor") ? "/anchor" : null) });
mod("lib/person-passkey", { parsePasskeyRegistration: () => null, installPasskey: () => null,
  readPasskeys: () => call("passkeys") ?? [],
  registerPasskey: async (b: Json) => { const r = call("registerPasskey", b); return r?.error ? { ok: false, ...r } : { ok: true, ...r }; },
});
mod("push-service", { sendNotice: () => null, sendPushToAll: async (p: Json) => { call("push", p); } });
mod("lib/request-signer", { resolveRequestSigner: () => ({ kind: call("signerHuman") ? "human" : "agent" }) });
mod("services/daemon-state", { topicsHome: () => "/topics-home" });
// live work
mod("db", { getDatabase: () => ({}), bestEffortWrite: (write: () => void) => write() });
mod("lib/subagent-store", { subagentPlan: () => null,
  runningSubagents: (_db: Json, k?: string) => call("running", k ?? null) ?? [],
  endedSubagents: (_db: Json, k: string) => call("ended", k) ?? [],
  lastUnreportedTurn: (_db: Json, id: string) => call("unreportedTurn", id),
  getSubagent: (_db: Json, id: string) => call("subagent", id),
});
mod("lib/subagent-runtime", { childPhase: (id: string) => call("phase", id) });
mod("lib/live-work", { liveWorkRows: (input: Json) => { log.push(["liveWorkRows", plain(input)]); return structuredClone(world.rows ?? []); }, endedTtlMs: () => 1000 });
mod("lib/child-weight", {
  subagentPlan: (_db: Json, id: string) => call("plan", id) ?? null,
  nativeChildWeight: (_db: Json, c: Json) => call("nativeWeight", c.id),
  cliChildWeight: (c: Json) => call("cliWeight", c.id),
});
mod("services/task-dispatcher", { summarizeToolInput: (n: string, i: Json) => call("summarize", n, i ?? null) ?? "" });
mod("routes/processes", { liveCommandsOf: (id: string) => call("commands", id) });
mod("routes/terminal", { liveCliChildren: (k: string) => call("cliChildren", k) ?? [] });
// browser bridge
const dispatch = async (tool: string, args: Json, context: string) => call("dispatch", tool, args, context);
mod("boot/resolve-context-topic", { findTopicIdByBrowserContextId: () => null });
mod("browser-tool-dispatcher", { dispatchBrowserToolCallByContext: dispatch, resolveContextIdForTopic: (t: Json) => call("contextIdForTopic", t.id) });
mod("routes/browser-login-request", {
  announceLoginRequest: (_d: Json, o: Json) => { call("loginRequest", o.contextId, o.detached, o.topicId ?? null, o.sessionKey ?? null); },
  routeLoginDone: async (_req: Json, pathname: string) => { log.push(["loginDone", pathname]); return null; },
});
mod("routes/browser-bridge-focus", { makeFocusPaneFlow: () => async (ctx: string) => !!call("focusPane", ctx) });
mod("routes/browser-open-pane-flow", {
  filingChatOf: (t: Json, hostOf?: (t: Json) => string | null) => (t.subagentOf ? hostOf?.(t) : null) ?? t.id,
  makeOpenPaneFlow: (deps: Json) => async (o: Json) => {
    const { announce, service: _s, onNavigationThrow, title, ...rest } = o;
    log.push(["openPane", plain({ contextId: rest.contextId, url: rest.url, ...(title === undefined ? {} : { title }), projectPath: rest.projectPath, surface: rest.surface, forceOpen: rest.forceOpen, navigationFatal: rest.navigationFatal })]);
    announce(o.url);
    const r = world.openPane ?? {};
    if (r.__throw) throw new Error(r.__throw);
    if (r.thrown !== undefined) onNavigationThrow(r.thrown);
    return deps.json(r.body ?? null, r.status ?? 200);
  },
});
mod("routes/browser-auto-open", {
  nativePageDeps: () => ({}),
  maybeOpenPaneForPageOp: async (d: Json, a: Json) => {
    const isTask = d.isTaskTopic(a.topic);
    log.push(["autoOpen", a.toolName, a.contextId, isTask, d.attempts.has(a.contextId)]);
    if (world.autoOpen) d.attempts.set(a.contextId, world.autoOpen);
  },
});
const BRIDGED = { observe: "browser_observe", save_state: "browser_save_state", "list-tabs": undefined } as Json;
mod("browser-tool-spec", { BRIDGED_BROWSER_ENDPOINTS: BRIDGED });
mod("browser-tools-handler", { resolveAgentNavUrl: (u: string) => call("resolveUrl", u) ?? u });
mod("browser-native-delegate", { nativeDelegateRegistry: { paneState: (id: string) => call("nativePane", id), listDelegated: () => [], isDelegated: () => false, delegateOp: async () => null } });
mod("browser-tab-inventory", { collectLiveContextIds: () => new Set(call("liveIds") ?? []), listBrowserTabs: async (_d: Json, own: Json) => call("listTabs", own) });
mod("lib/agent-auth", { agentAuthOk: () => world.token !== false });
mod("lib/browser-bridge-warn", { bridgeErrorText: (e: Error) => e.message, warnBridgeServerError: (t: string, c: string, s: number, r: Json) => { call("warn", t, c, s, r instanceof Error ? r.message : String(r)); } });
mod("lib/port-project-owner", { checkPortOwnership: async () => null, formatPortWarning: () => "", realPortOwnerDeps: () => ({}) });
// outbound
class OutboundConfigError extends Error { constructor(m: string, public variable?: string) { super(m); } }
class OutboundStagingError extends Error {}
const config = (name: string, ...args: Json[]) => {
  const r = call(name, ...args);
  if (r?.__config) throw new OutboundConfigError(r.__config, r.variable);
  return r;
};
let gateDepsSeen: Json = null;
mod("lib/outbound-config", {
  OutboundConfigError,
  readMailConfig: () => config("mailRoster"),
  pickAccount: (_r: Json, a?: string) => config("pickAccount", a ?? null),
  readGoogleConfig: () => config("googleConfig"),
  readGoogleClient: (f: string) => config("googleClient", f),
});
mod("lib/outbound-cli", {
  resolveCliPath: (cli: string | undefined) => config("resolveCli", cli ?? null),
  runCli: async (o: Json) => call("runCli", o.file, o.argv, o.env, o.timeoutMs),
});
mod("lib/outbound-gate", {
  confirmOutbound: async (deps: Json, r: Json) => {
    gateDepsSeen = deps;
    return call("confirm", { sessionKey: r.sessionKey, toolName: r.toolName, header: r.header, summary: r.summary, digest: r.digest, legMs: r.legMs, hold: r.hold ?? null }) ?? { state: "confirmed" };
  },
  findWaitingToolRow: (c: Json) => (c.blocks === "W" ? {} : null),
});
mod("lib/outbound-mail-ledger", { MAIL_DELIVERY_KIND: "mail", mailDeliveryKey: (k: Json) => (typeof k === "string" && k ? k : null) });
mod("routes/outbound-mail-send", {
  childEnv: (extra: Json) => extra,
  shortSubject: (s: string) => s,
  createMailSend: ({ json }: Json) => ({
    ledger: { registry: {
      get: (k: string) => { const s = call("ledgerState", k); return s == null ? undefined : { state: s }; },
      payloadOf: (k: string) => call("ledgerPayload", k) ?? undefined,
      hold: (k: string, _kind: string, p: Json) => !!call("ledgerHold", k, plain(p)),
      updatePayload: (k: string, p: Json) => { call("ledgerUpdate", k, plain(p)); },
      drop: (k: string, r: string) => !!call("ledgerDrop", k, r),
      start: (k: string) => !!call("ledgerStart", k),
    } },
    answerKnown: (k: string, hold?: string) => { const r = call("answerKnown", k, hold ?? null); return json(r.body, r.status); },
    sendConfirmed: async (p: Json, a: Json, k: Json) => { const r = call("sendConfirmed", plain(p), a, k); return { body: r.body, status: r.status }; },
  }),
});
mod("lib/outbound-staging", {
  OutboundStagingError,
  freezeAttachments: (k: string, files: Json) => {
    const r = call("freeze", k, files);
    if (r?.__config) throw new OutboundStagingError(r.__config);
    return r;
  },
  discardStaging: (d: string) => { call("discard", d); },
});
mod("lib/outbound-summary", {
  announcedCut: (t: string) => t,
  gmailSendsMail: (p: Json) => p.method === "send",
  decodeRawMail: (b: Json) => b?.mail ?? null,
  googleWriteSummary: (p: Json) => `${p.call}|${p.params ?? "null"}|${p.body ?? "null"}|${p.maxChars}`,
});
mod("lib/turn-body-flush", { flushTurnBody: (k: string) => { call("flush", k); } });
mod("lib/ask-user-bridge", { deliverAnswer: () => {} });
mod("services/agent-census", { boardTaskForSession: (_db: Json, k: string) => call("card", k) });
mod("services/tasks", {
  createTaskService: () => ({
    addComment: (a: Json) => { const id = call("comment", a.taskId, a.projectId, a.content, a.questionOptions, a.messageId, !!a.quiet); return id ? { id } : null; },
    get: (id: string) => { const t = call("task", id); return t ? { task: t } : undefined; },
  }),
});

let kimiSpec: Json = null;
mod("lib/cli-bin", { HOME: "/h", WINDOWS_NPM_DIR: "/h/npm", createBinResolver: (spec: Json) => { kimiSpec = spec; return { resolve: () => null, resetCache: () => {} }; } });

// --- the harness ---------------------------------------------------------------
const reply = (body: Json, status = 200) => new Response(JSON.stringify(body), { status });
const ctx: Json = {
  db: { prepare: () => ({ all: (k: string) => call("rows", k) ?? [] }) },
  json: reply,
  readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
  matchRoute: (pathname: string, pattern: string) => {
    const want = pattern.split("/"), got = pathname.split("/");
    if (want.length !== got.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < want.length; i++) {
      if (want[i]!.startsWith(":")) params[want[i]!.slice(1)] = decodeURIComponent(got[i]!);
      else if (want[i] !== got[i]) return null;
    }
    return params;
  },
  slugify: (n: string) => n.toLowerCase().replaceAll(" ", "-"),
  getTopicById: (id: string) => call("topicById", id),
  getTopicBySessionKey: (k: string) => call("topicBySession", k),
  loadLocalMessages: (k: string, o?: Json) => call(o ? "leanMessages" : "messages", k) ?? [],
  hydrateMessageBodies: (m: Json[]) => { call("hydrate", m[0].id); },
  saveSingleTopic: (t: Json) => { call("saveTopic", plain(t.browserState ? t : { ...t, updatedAt: "<now>" })); },
  broadcastToAll: (f: Json) => { call("broadcast", plain(f.topic ? { ...f, topic: { ...f.topic, updatedAt: "<now>" } } : f)); },
  isStreaming: (k: string) => call("streaming", k),
  updateToolCallFields: (k: string, id: string, fields: Json, o: Json) => { call("updateToolCall", k, id, fields, o.rowId); },
};

const driver = startDriver();
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-routes-")));
let bun: Json = {};
beforeAll(async () => {
  bun = {
    ...(await import(join(S, "routes/commandRouting"))),
    ...(await import(join(S, "routes/clearPolicy"))),
    ...(await import(join(S, "routes/subagentProcesses"))),
    ...(await import(join(S, "routes/claude-pane-args"))),
    ...(await import(join(S, "lib/env-alias"))),
    ...(await import(join(S, "lib/slash-command-menu"))),
    ...(await import(join(S, "control-tools"))),
    ...(await import(join(S, "routes/autoname"))),
    ...(await import(join(S, "routes/person-key"))),
    ...(await import(join(S, "routes/live-work"))),
    ...(await import(join(S, "routes/browser-bridge"))),
    ...(await import(join(S, "routes/outbound"))),
  };
});
afterAll(() => { driver.stop(); rmSync(root, { recursive: true, force: true }); });

const rust = async (fn: string, ...args: Json[]) => {
  const answer = await driver.ask("routes", fn, ...args);
  if (answer.err) throw new Error(answer.err);
  return answer.ok as Json;
};
const reset = (w: Json) => { world = w; log = []; };

/** One request through a Bun router, as `{answer}` or `{thrown}`. */
async function ask(router: Json, r: Json): Promise<Json> {
  const url = new URL(`http://topics${r.path}`);
  const req = new Request(url, { method: r.method ?? "POST", body: (r.method ?? "POST") === "GET" ? undefined : r.body });
  try {
    const res = await router(req, url, url.pathname, r.method ?? "POST");
    return { answer: res ? { status: res.status, body: await res.json() } : null };
  } catch {
    return { thrown: true };
  }
}
const same = (a: Json, b: Json) => expect(a).toEqual(plain(b));

// --- the cases -----------------------------------------------------------------
describe("pure decisions", () => {
  test("command routing", async () => {
    const names = [null, "", "  ", " codex ", "claude-code-team", "claude-code", " x "];
    for (const a of names) {
      same(await rust("reasoningElsewhereMessage", a), bun.reasoningElsewhereMessage(a));
      for (const b of names) {
        same(await rust("declaredProviderName", a, b), bun.declaredProviderName(a, b) ?? null);
        const table: Json = { codex: "m1", "claude-code": "m2" };
        same(await rust("fallbackModelFor", a, b, table), bun.fallbackModelFor(a, b, (n: string) => ({ defaultModel: () => table[n] ?? null })));
      }
    }
  });
  test("clear policy", async () => {
    for (const reset of [false, true]) for (const send of [false, true]) {
      const provider = { ...(reset ? { resetSession() {} } : {}), ...(send ? { sendToSession() {} } : {}) };
      same(await rust("clearActionFor", reset, send), bun.clearActionFor(provider));
    }
  });
  test("sub-agent processes", async () => {
    const sessions = [
      { sessionKey: "topic:a:subagent:explore", status: "active" },
      { sessionKey: "topic:a:subagent:", status: "idle", updatedAt: "u" },
      { sessionKey: "subagent", label: "L", createdAt: "c", status: null },
      { sessionKey: "topic:a", status: "active" }, { label: "x" }, { sessionKey: "x:subagent:y", label: "", createdAt: "" },
    ];
    same(await rust("subagentProcesses", sessions, "NOW"), bun.subagentProcesses(sessions, () => "NOW"));
  });
  test("claude pane argv", async () => {
    const w = { systemPrompt: "be nice \"é\"", paneSettings: { hooks: { a: 1.0 }, effortLevel: "x" }, launchArgs: ["--model", "m"] };
    for (const input of [
      { skipPermissions: false }, { resume: "r", sessionId: "s", skipPermissions: true }, { sessionId: "s", skipPermissions: false, effort: "high" },
      { resume: "", sessionId: "s", launch: { model: "m" }, effort: "low" }, { skipPermissions: true, launch: null, effort: "", mcp: { path: "/c.json", strict: true } },
      { skipPermissions: false, mcp: { path: "/c.json", strict: false } },
    ]) {
      reset(w);
      same(await rust("claudePaneArgs", input, w), bun.claudePaneArgs(input));
    }
  });
  test("deprecated env alias warns once", async () => {
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => { said.push(m); };
    bun.__resetDeprecatedEnvWarnings();
    await rust("resetEnv");
    bun.warnDeprecatedEnv("OLD", "NEW");
    bun.warnDeprecatedEnv("OLD", "NEW");
    console.warn = warn;
    expect([await rust("warnDeprecatedEnv", "OLD", "NEW"), await rust("warnDeprecatedEnv", "OLD", "NEW")]).toEqual([said[0]!, null]);
    expect(said).toHaveLength(1);
  });
  test("where kimi is looked for", async () => {
    await import(join(S, "lib/kimi-bin"));
    same(await rust("kimiSpec", "/h", "/h/npm"), kimiSpec);
  });
  test("google verbs and the digest", async () => {
    for (const m of ["", " ", "list", "LIST", "getProfile", "send", "insert", "schema", "readonly", "delete", " Export "]) same(await rust("googleCallWrites", m), bun.googleCallWrites(m));
    for (const parts of [[], ["a", 1, 1.5, null, true], ["é\u2028\"\\", { b: 1, "2": 2 }], [1e21, 1e-7, -0, [["f", 3, "h"]]]]) same(await rust("payloadDigest", parts), bun.payloadDigest(parts));
  });
});

describe("slash menu", () => {
  test("descriptions read from files", async () => {
    const texts = [
      "---\ndescription: Riassunto\n---\n", "---\nname: a\n  Description:   \"quoted\"   \n---\nbody", "---\r\ndescription: 'crlf'\r\n---\r\n", "# title\n\n---\nfirst line\n",
      "", "---\n---\n", "---\ndescription:\n  folded\n---", `${"x".repeat(150)}\n`, `---\ndescription: ${"é".repeat(140)}\n---`, "\uFEFF---\ndescription: bom\n---", "---description: no newline",
    ];
    for (const [i, text] of texts.entries()) {
      const file = join(root, `d${i}.md`);
      writeFileSync(file, text);
      same(await rust("describeSlashFile", file), bun.describeSlashFile(file));
    }
    same(await rust("describeSlashFile", join(root, "none.md")), bun.describeSlashFile(join(root, "none.md")));
  });
  test("per engine", async () => {
    const skill = join(root, "vai.md"), bare = join(root, "bare.md");
    writeFileSync(skill, "---\ndescription: la skill vai\n---\n");
    writeFileSync(bare, "");
    const commandFiles = [{ name: "vai", file: skill, kind: "skill" }, { name: "Recap", file: bare, kind: "command" }, { name: "recap", file: bare, kind: "command" }, { name: "a-b", file: bare, kind: "command" }, { name: "a_b", file: bare, kind: "command" }, { name: "a:b", file: bare, kind: "command" }, { name: "a1", file: bare, kind: "command" }];
    const commands = [{ name: "init" }, { name: "code-review", description: "d".repeat(130), argumentHint: "[n]" }, { name: "agents", argumentHint: "" }, { name: "vai" }, { name: "Recap", description: "from the CLI" }, { name: "marketing:brief" }, { name: "off-skill" }];
    const marked = commands.map((c) => ({ ...c, builtin: c.name === "init" }));
    for (const provider of [null, "", "topics", "claude-code", "codex", "gemini"]) {
      for (const found of [null, { from: "chat", commands }, { from: "engine", commands }, { from: "project", commands: marked }, { from: "chat", commands: [] }]) {
        const w = { commandFiles, engineCommands: found, disabledSkills: ["off-skill"], nativeSkills: [{ name: "s", description: "n".repeat(120) }] };
        const q = { provider, sessionKey: "k", projectPath: "/p", cwd: "/c", home: "/h" };
        reset(w);
        const entries = plain(bun.slashMenuEntries(q));
        expect(await rust("slashMenu", w, q)).toEqual({ entries, log: plain(log) });
      }
    }
  });
});

describe("control tools", () => {
  test("the list", async () => {
    same(await rust("controlSpecs"), { specs: bun.CONTROL_TOOL_SPECS, tools: bun.controlTools, is: [true, false] });
  });
  const cases: Array<[string, Json, Json]> = [
    ["switch_topic", {}, {}], ["switch_topic", { topic_id: 3 }, {}], ["switch_topic", { topic_id: "x" }, { switchTopic: "t9" }], ["switch_topic", { topic_id: "x" }, { switchTopic: { __fail: "no such", code: "not_found" } }],
    ["new_topic", { title: "  " }, {}], ["new_topic", { title: " Plan " }, { createTopic: "n1" }],
    ["open_project", {}, {}], ["open_project", { ref: "p" }, {}], ["open_project", { ref: "p" }, { resolveProjectRef: "/w/p" }],
    ["create_project", { name: "../!" }, {}], ["create_project", { name: " My App_1 " }, { scaffold: { dir: "/w/MyApp_1", exists: false }, listProjectDirs: ["/w/a"] }],
    ["create_project", { name: "a" }, { scaffold: { dir: "/w/a", exists: true } }], ["create_project", { name: "a" }, { scaffold: { dir: "/w/a", exists: false }, listProjectDirs: { __throw: "scan" }, projectCreated: { __throw: "hub" } }],
    ["resolve_tab", {}, {}], ["resolve_tab", { ref: "/tab/x" }, {}], ["resolve_tab", { ref: "/tab/x" }, { resolveTab: "unwired" }], ["resolve_tab", { ref: " /task/1 " }, { resolveTab: { kind: "task", list: [], o: {}, n: 1.5, s: "é\n" } }],
    ["nope", {}, {}], ["switch_topic", null, {}],
  ];
  test("dispatch, with its errors", async () => {
    const topic = { id: "t1" };
    for (const [name, args, w] of cases) {
      reset(w);
      const deps: Json = {
        resolveProjectRef: (r: string) => call("resolveProjectRef", r),
        bindTopicToProject: (id: string, dir: string) => { call("bind", id, dir); return true; },
        workspaceDir: "/w",
        listProjectDirs: () => call("listProjectDirs") ?? [],
        onProjectCreated: (t: Json, dir: string) => { call("projectCreated", t.id, dir); },
        ...(w.resolveTab === "unwired" ? {} : { resolveTab: (r: string) => call("resolveTab", r) }),
      };
      let out: Json;
      try { out = { ok: await bun.dispatchControlToolCall(name, args, topic, deps) }; } catch (e: Json) { out = { message: e.message, code: e.code ?? null }; }
      // An unwired resolver is asked only to say it is not there.
      const got = await rust("control", { listProjectDirs: [], ...w }, name, args, topic);
      if (w.resolveTab === "unwired") got.log = got.log.filter((l: Json) => l[0] !== "resolveTab");
      expect({ name, args, ...got }).toEqual(plain({ name, args, ...out, log }));
    }
  });
});

describe("auto-name", () => {
  const topic = { id: "t1", name: "Nn trovo la stessa ui", nameSource: "auto", nameRounds: 0, icon: "i", sessionKey: "topic:t1" };
  const messages = [{ role: "user", content: "hi ".repeat(100) }, { role: "assistant", content: "ok" }];
  const long = Array.from({ length: 6 }, (_, i) => [{ role: "user", content: `ask ${i} ${"é".repeat(800)}` }, { role: "assistant", content: `done ${i} \n` + "```\ncode\n```" }]).flat();
  const wrapped = [
    { role: "user", content: "> quoted\n\n[Attached file: /a.png]\n[Context files]\nx\n[/Context files]\nfix [@Plan](/tab/chat/t2) «q»" },
    { role: "user", content: "```\nonly code\n```" }, { role: "user", content: "and this" }, { role: "user", content: "and that" },
    { role: "assistant", content: "ok" },
  ];
  const named = "<chat-name>Trip to the lake</chat-name>";
  const worlds: Json[] = [
    {}, { topicById: topic, messages: [] }, { topicById: topic, messages: messages.slice(1) }, { topicById: topic, orchestratorTopic: true },
    { topicById: topic, messages, complete: named }, { topicById: topic, messages, complete: `Sure: ${named} done`, detectProjectPath: "/p" },
    // The person's name, and a chat with no answer yet: the model is not asked.
    { topicById: { id: "t1", name: "Mine", icon: "i", projectPath: "/q", sessionKey: "topic:t1" }, messages, complete: named, detectProjectPath: "/p" },
    { topicById: topic, messages: [messages[0], messages[0]], complete: named },
    // No usable name: one try is spent, the second is the last.
    { topicById: { id: "t1", nameSource: "auto", sessionKey: "topic:t1" }, messages, complete: "service error HTTP 500" },
    { topicById: { ...topic, nameRounds: -1 }, messages, complete: "<chat-name>SAME</chat-name>" },
    { topicById: topic, messages, complete: "<chat-name>Error: CLI exited with code 1</chat-name>" },
    { topicById: topic, messages, complete: { __throw: "down" } },
    { topicById: topic, messages, complete: '<chat-name>🚀 **"Fix login on iPad".**</chat-name>' },
    // The second look, and what is past it.
    { topicById: { ...topic, nameRounds: 1 }, messages, complete: named },
    { topicById: { ...topic, nameRounds: 1 }, messages: long, complete: named },
    { topicById: { ...topic, nameRounds: 1 }, messages: long, complete: "<chat-name>SAME</chat-name>" },
    { topicById: { ...topic, nameRounds: 2 }, messages: long, complete: named },
    { topicById: topic, messages: long, complete: named },
    { topicById: topic, messages: wrapped, complete: named },
  ];
  test("answer, naming and writes", async () => {
    const quiet = { log: console.log, warn: console.warn };
    console.log = console.warn = () => {};
    try {
      for (const [i, w] of worlds.entries()) {
        for (const r of [{ path: "/api/topics/t1/auto-name" }, { path: "/api/topics/t1/auto-name", method: "GET" }]) {
          reset(w);
          const router = bun.createAutoNameRouter(ctx, {
            detectProjectPathFromMessages: () => call("detectProjectPath"),
            bindTopicToProject: (id: string, dir: string) => { call("bind", id, dir); return true; },
            resolveProvider: () => ({ complete: async (m: Json) => ({ content: call("complete", m[0].content) ?? "" }) }),
          });
          const out = await ask(router, r);
          await Bun.sleep(5);
          const got = await rust("autoName", w, r);
          // How often each side reads the topic is its own business.
          const reads = (l: Json[]) => l.filter((e) => e[0] !== "topicById");
          expect({ i, ...got, log: reads(got.log) }).toEqual(plain({ i, ...out, log: reads(log) }));
        }
      }
    } finally {
      Object.assign(console, quiet);
    }
  });
});

describe("person key", () => {
  const human = { signerHuman: true, pairedOwner: true, rootAnchor: true, registerPasskey: { fingerprint: "aa" } };
  const cases: Array<[Json, Json]> = [];
  for (const path of ["/api/person-key", "/api/person-key/approve", "/api/person-key/code", "/api/person-passkey", "/api/other"]) {
    for (const method of ["GET", "POST", "PUT"]) cases.push([{}, { path, method }], [human, { path, method }]);
  }
  cases.push(
    [human, { path: "/api/person-key/approve", body: '{"fingerprint":"0123456789abcdef"}' }],
    [human, { path: "/api/person-key/approve", body: '{"fingerprint":"0123456789ABCDEF"}' }],
    [human, { path: "/api/person-key/approve", body: "null" }],
    [{ signerHuman: true }, { path: "/api/person-key/approve", body: "{}" }],
    [{ signerHuman: true }, { path: "/api/person-key/code" }],
    [{ signerHuman: true, sendCode: { error: "no channel", status: 501 } }, { path: "/api/person-key/code" }],
    [{ ...human, registerPasskey: { fingerprint: "ff" } }, { path: "/api/person-passkey", body: '{"a":1}' }],
    [{ ...human, registerPasskey: { error: "bad", status: 400 } }, { path: "/api/person-passkey", body: "junk" }],
    [{ signerHuman: true, pairedOwner: true }, { path: "/api/person-passkey" }],
    [{ passkeys: [{ credentialId: "c", rpId: "r", secret: "s" }, { rpId: "r" }] }, { path: "/api/person-passkey", method: "GET" }],
    [{ keyStatus: { enrolled: true, fingerprint: "f", codeChannel: null }, verifiedPerson: true }, { path: "/api/person-key", method: "GET" }],
    [{ signerHuman: true, enroll: { replaced: true } }, { path: "/api/person-key", body: '{"publicKey":"k","code":"1"}' }],
    [{ signerHuman: true, enroll: { error: "needs a code", status: 401 } }, { path: "/api/person-key", body: "[1]" }],
  );
  test("routes", async () => {
    for (const [w, r] of cases) {
      reset(w);
      const out = await ask(bun.createPersonKeyRoutes(ctx), r);
      expect({ r, ...(await rust("personKey", w, r)) }).toEqual(plain({ r, ...out, log }));
    }
  });
  test("key change and enrol notices", async () => {
    bun.createPersonKeyRoutes(ctx);
    for (const to of ["abc", null]) {
      reset({});
      const change = { type: "person-key:changed", to };
      listeners.change!(change);
      listeners.enroll!("ffff");
      same((await rust("personKeyEvents", {}, change, "ffff")).log, log);
    }
  });
});

describe("live work", () => {
  const long = `first\n  ${"y".repeat(250)}  \n\n`;
  const rows = [{ kind: "agent", id: "a", state: "working" }, { kind: "command", id: "c" }, { kind: "agent", id: "b", state: "ended" }, { kind: "agent", id: "gone", state: "working" }, { kind: "agent", id: "d", state: "working" }];
  const base: Json = {
    cliChildren: [{ id: "c1", name: "n", tool: { name: "Bash", input: { command: "ls" } } }, { id: "c2", tool: null }],
    running: [{ id: "a", name: "A", createdAt: "t", sessionKey: "s-a", runtime: "topics", parentSessionKey: "k" }, { id: "z", runtime: "claude-code", parentSessionKey: "k2" }, { id: "n", runtime: "topics", sessionKey: null, parentSessionKey: "k" }],
    ended: [{ id: "b", name: "B", createdAt: "t", runtime: "other", sessionKey: null, endedAt: "e" }, { id: "e", runtime: "topics", reportedAt: "r" }],
    commands: [{ id: "cmd" }], rows, "subagent:a": { id: "a", runtime: "topics" }, "subagent:b": { id: "b", runtime: "claude-code" }, "subagent:d": { id: "d", runtime: "topics" },
    "nativeWeight:a": { kb: 1 }, "cliWeight:b": { kb: 2 }, "plan:a": { firstMs: 5, reviseAtMs: null, revisedMs: null },
    "topicBySession:k": { id: "top", sessionKey: "k" },
  };
  const variants: Json[] = [
    { leanMessages: [{ id: "m1", role: "assistant", content: long, toolCalls: [] }, { id: "m2", role: "user", content: "u" }] },
    { leanMessages: [{ id: "m1", role: "assistant", content: "  ", toolCalls: [{ name: "Read", args: {} }] }], summarize: "file.ts" },
    { leanMessages: [{ id: "m1", role: "assistant", content: "done", partial: true, toolCalls: [{ name: "Read" }] }], phase: "working" },
    { leanMessages: [{ id: "m1", role: "assistant", content: "", toolCalls: [] }], unreportedTurn: { at: 1 } },
    { leanMessages: { __throw: "db" } }, { leanMessages: [] }, { leanMessages: [{ id: "m1", role: "assistant", content: "x" }], hydrate: { __throw: "bad" } },
  ];
  test("the strip and the children of every chat", async () => {
    for (const variant of variants) {
      const w = { ...base, ...variant };
      reset(w);
      const work = bun.liveWorkOf(ctx, { id: "top", sessionKey: "k" });
      expect(await rust("liveWork", w, { id: "top", sessionKey: "k" })).toEqual(plain({ work, log }));
      reset(w);
      const children = bun.liveChildrenOf(ctx);
      expect(await rust("liveChildren", w)).toEqual(plain({ work: children, log }));
    }
  });
});

describe("browser bridge", () => {
  const topic = { id: "topic-1234567890", sessionKey: "s", projectPath: "/p" };
  const bridged = { observe: "browser_observe", save_state: "browser_save_state" };
  const base: Json = {
    bridged, "topicById:t1": topic, "topicBySession:s1": topic, "terminal:term1": { id: "term1", name: "T", cwd: "/w" }, "terminal:bare": { id: "bare", name: "B", cwd: "" },
    contextIdForTopic: "ctx-1", liveIds: ["ctx-1", "other"], openPane: { body: { ok: true } }, dispatch: { ok: true, handle: "h1" }, listTabs: [{ id: "a" }], focusPane: true, autoOpen: 5,
  };
  const worlds: Json[] = [
    {}, { service: false }, { token: false }, { orchestratorSession: true }, { orchestratorTopic: true }, { taskForTopic: "task-abcdef123" }, { taskForTopic: "task-abcdef123", taskBrowserOff: true },
    { "topicById:t1": { ...topic, mcpPolicy: "bridge-only" }, hostTopic: "parent" }, { "topicById:t1": { ...topic, subagentOf: "topic:parent" }, hostTopic: "parent" }, { hostTopic: "parent" }, { hostTopic: "topic-1234567890" },
    { "topicById:t1": { ...topic, browserState: { viewport: { w: 1 }, url: "old" } }, taskForTopic: "task-abcdef123" },
    { openPane: { status: 500, body: { error: "boom" } } }, { openPane: { status: 502, body: {}, thrown: "nav died" } }, { resolveUrl: { __throw: "refused url" } },
    { dispatch: { error: "tool said no" } }, { dispatch: { __throw: "crashed" } }, { dispatch: { handle: "" } }, { listTabs: { __throw: "inv" } }, { destroyContext: { __throw: "none" } },
    { nativePane: { url: "u" }, liveIds: [] }, { loginRequest: { __throw: "x" } },
  ];
  const bodies = [undefined, "junk", "{}", '{"url":"http://x.test/","name":" Shot 1 "}', '{"url":"u","name":"!!!"}', '{"contextId":"ctx-1","handle":"hh","loginRequest":true,"detached":true}',
    '{"contextId":"nope"}', '{"domains":["a",1,null],"profile":"p","dry_run":1,"browser":"arc"}', "null", "7"];
  const paths = [
    ...["open-pane", "close-pane", "import-chrome", "observe", "save_state", "list-tabs", "focus-pane", "unknown"].flatMap((t) => [`/api/topics/t1/browser/${t}`, `/api/sessions/s1/browser/${t}`]),
    "/api/sessions/term1/browser/open-pane", "/api/sessions/bare/browser/open-pane", "/api/sessions/term1/browser/close-pane", "/api/sessions/term1/browser/observe", "/api/sessions/term1/browser/focus-pane",
    "/api/topics/missing/browser/open-pane", "/api/topics/missing/browser/close-pane", "/api/topics/missing/browser/observe", "/api/sessions/nobody/browser/import-chrome",
    "/api/sessions/%E0%A4%A/browser/open-pane", "/api/topics/%zz/browser/observe", "/api/sessions/a%2541/browser/open-pane", "/api/topics/t1/other",
  ];
  test("every route in every world", async () => {
    let compared = 0;
    for (const [i, variant] of worlds.entries()) {
      const w = { ...base, ...variant };
      if (w.taskBrowserOff) process.env.TOPICS_TASK_BROWSER = "0";
      for (const path of paths) {
        for (const body of bodies) {
          // The same request twice: the second sees what the router remembered.
          const requests = [{ path, body }, { path, body }];
          reset(w);
          const router = bun.createBrowserBridgeRouter(ctx, {
            getTerminalSessionById: (id: string) => call("terminal", id) ?? undefined,
            taskForTopic: (id: string) => { const t = call("taskForTopic", id); return t ? { id: t } : null; },
            taskByIdPrefix: () => null,
            browserNavigatedTopics: { add: (id: string) => { log.push(["navigated", id]); } },
            persistTaskTab: (...a: Json[]) => { call("persistTaskTab", ...a); },
            attachLoginHandle: (...a: Json[]) => { call("attachLogin", ...a); },
            paneAttachedTo: (id: string) => !!call("paneAttached", id),
            paneWaitMs: 0,
            browserHostTopicOf: (t: Json) => call("hostTopic", t.id),
          }, w.service === false ? undefined : ({ getUrl: () => null, destroyContext: async (id: string) => { call("destroyContext", id); }, listContexts: () => [] } as Json));
          const realNow = Date.now;
          Date.now = () => 1_700_000_000_000;
          const answers: Json[] = [];
          try { for (const r of requests) answers.push(await ask(router, r)); } finally { Date.now = realNow; }
          const got = await rust("browser", w, requests);
          expect({ i, path, body, ...got }).toEqual(plain({ i, path, body, answers, log }));
          compared++;
        }
      }
      delete process.env.TOPICS_TASK_BROWSER;
    }
    expect(compared).toBe(worlds.length * paths.length * bodies.length);
  }, 120_000);
});

describe("outbound", () => {
  const workspace = join(root, "ws");
  const outside = join(root, "outside.txt");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  writeFileSync(join(workspace, "sub", "a.pdf"), "pdf");
  writeFileSync(outside, "secret");
  symlinkSync(outside, join(workspace, "leak.pdf"));
  symlinkSync(join(root, "nowhere"), join(workspace, "dangling"));
  const base: Json = {
    topicBySession: { id: "t1", projectPath: ` ${workspace} ` }, mailRoster: { a: 1 }, pickAccount: { name: "work" },
    freeze: { dir: "/stage", files: [{ name: "a.pdf", bytes: 1310720, sha256: "abc", shortSha: "ab" }, { name: "b", bytes: 1536, sha256: "d", shortSha: "d" }] },
    card: { taskId: "tk", projectId: "pr" }, comment: "c1", task: { id: "tk" }, sendConfirmed: { body: { sent: true }, status: 200 },
    answerKnown: { body: { known: true }, status: 200 }, ledgerHold: true, ledgerStart: true, ledgerDrop: true,
    googleConfig: { configDir: "/g", clientSecretFile: "/s.json", cli: "gws" }, googleClient: { clientId: "id", clientSecret: "sec" }, resolveCli: "/bin/gws",
    runCli: { timedOut: false, exitCode: 0, stdout: "out", stderr: "" },
  };
  const mailBody = (extra: Json = {}) => JSON.stringify({ to: " a@example.test ", subject: "Hi", body: "  Text  ", ...extra });
  const googleBody = (extra: Json = {}) => JSON.stringify({ service: "calendar", resource: "events", method: "insert", ...extra });
  const mail = "/api/sessions/s%3A1/outbound/mail";
  const google = "/api/sessions/s1/outbound/google";
  const cases: Array<[Json, Json]> = [
    [{}, { path: mail, body: "junk" }], [{}, { path: mail, body: '{"to":" ","subject":"s","body":"b"}' }], [{ orchestratorSession: true }, { path: mail, body: mailBody() }],
    [{}, { path: mail, body: mailBody() }], [{}, { path: mail, body: mailBody({ cc: " c@example.test ", account: "x", legMs: 5, hold: " h " }) }],
    [{ mailRoster: { __config: "set it", variable: "TOPICS_MAIL" } }, { path: mail, body: mailBody() }], [{ mailRoster: { __throw: "disk" } }, { path: mail, body: mailBody() }],
    [{ pickAccount: { __config: "not yours" } }, { path: mail, body: mailBody() }],
    ...["x", [], ["sub/a.pdf", 3, " "], [join(workspace, "sub/a.pdf")], ["../outside.txt"], ["leak.pdf"], ["dangling"], ["missing.pdf"], null].map((attachments): [Json, Json] => [{}, { path: mail, body: mailBody({ attachments }) }]),
    [{ topicBySession: null }, { path: mail, body: mailBody({ attachments: ["a"] }) }], [{ freeze: { __config: "too big" } }, { path: mail, body: mailBody() }],
    [{ freeze: { dir: "/stage", files: [] }, confirm: { state: "pending", hold: "h2" } }, { path: mail, body: mailBody({ legMs: 90000 }) }],
    [{ confirm: { __throw: "nobody to ask" } }, { path: mail, body: mailBody({ key: "k" }) }], [{ confirm: { __throw: "nobody" }, card: null }, { path: mail, body: mailBody() }],
    [{ ledgerState: "delivered" }, { path: mail, body: mailBody({ key: "k", hold: "h" }) }],
    [{ ledgerState: "pending", confirm: { state: "pending", hold: "h", askId: "q", toolCallId: "tc" } }, { path: mail, body: mailBody({ key: "k" }) }],
    [{ ledgerState: "pending", ledgerHold: false, ledgerPayload: { askId: "q", toolCallId: "tc" }, confirm: { state: "pending", hold: "h", askId: "q", toolCallId: "tc" } }, { path: mail, body: mailBody({ key: "k" }) }],
    [{ confirm: { state: "pending", hold: "h" } }, { path: mail, body: mailBody({ key: "k" }) }],
    [{ confirm: { state: "refused", reason: "no" } }, { path: mail, body: mailBody({ key: "k" }) }], [{ confirm: { state: "refused", reason: "no" }, ledgerDrop: false }, { path: mail, body: mailBody({ key: "k" }) }],
    [{ confirm: { state: "refused", reason: "no" }, comment: { __throw: "board" } }, { path: mail, body: mailBody() }],
    [{}, { path: mail, body: mailBody({ key: "k" }) }], [{ ledgerStart: false }, { path: mail, body: mailBody({ key: "k" }) }],
    [{}, { path: google, body: "{}" }], [{ orchestratorSession: true }, { path: google, body: googleBody() }], [{}, { path: google, body: googleBody({ method: "send" }) }],
    [{}, { path: google, body: googleBody({ subresource: "--upload-file=x" }) }], [{}, { path: google, body: googleBody({ resource: "+forward" }) }],
    [{}, { path: google, body: googleBody({ params: { b: 2, "1": 1.0 }, body: { summary: "é", mail: { to: "p", subject: "S" } } }) }],
    [{}, { path: google, body: googleBody({ method: "list", params: "--x", body: null }) }],
    [{ confirm: { state: "pending" } }, { path: google, body: googleBody() }], [{ confirm: { state: "refused", reason: "r" } }, { path: google, body: googleBody() }], [{ confirm: { __throw: "t" } }, { path: google, body: googleBody() }],
    [{ googleConfig: { __config: "no google", variable: "V" } }, { path: google, body: googleBody() }], [{ googleClient: { __config: "bad client", variable: "F" } }, { path: google, body: googleBody() }],
    [{ resolveCli: { __config: "no cli", variable: "TOPICS_GOOGLE_CLI" } }, { path: google, body: googleBody() }], [{ resolveCli: { __config: "no cli" } }, { path: google, body: googleBody({ method: "get" }) }],
    [{ runCli: { timedOut: true, exitCode: null, stdout: "", stderr: "" } }, { path: google, body: googleBody() }],
    [{ runCli: { timedOut: false, exitCode: 2, stdout: "so", stderr: `  ${"e".repeat(500)}  ` } }, { path: google, body: googleBody() }],
    [{ runCli: { timedOut: false, exitCode: null, stdout: " only out ", stderr: "" } }, { path: google, body: googleBody({ method: "list" }) }],
    [{}, { path: google, body: googleBody({ body: { mail: { to: "", subject: "S" } } }) }],
    [{}, { path: "/api/sessions/%zz/outbound/mail", body: "{}" }], [{}, { path: "/api/sessions/a%25/outbound/mail", body: "{}" }], [{}, { path: mail, method: "GET" }], [{}, { path: "/api/sessions/s/outbound/other" }],
  ];
  test("both doors", async () => {
    for (const [i, [variant, r]] of cases.entries()) {
      const w = { ...base, ...variant };
      reset(w);
      const out = await ask(bun.createOutboundRouter(ctx, { env: {} }), r);
      expect({ i, ...(await rust("outbound", w, r)) }).toEqual(plain({ i, ...out, log }));
    }
  });
  test("what the gate is given", async () => {
    for (const [w, rowId] of [
      [{ streaming: { unattended: true, messageId: "m" }, rows: [{ id: "r0", blocks: null }, { id: "r1", blocks: "W", waiting: true }], topicBySession: { id: "t" }, comment: "c", task: { id: "t" } }, "r1"],
      [{ rows: { __throw: "db" }, comment: { __throw: "no" } }, null],
    ] as Array<[Json, Json]>) {
      reset({ ...base, confirm: { state: "pending" } });
      await ask(bun.createOutboundRouter(ctx, { env: {} }), { path: mail, body: mailBody() });
      reset(w);
      const deps = gateDepsSeen;
      const unattended = deps.unattended("s1");
      const row = deps.lastToolRow("s1", "tool")?.id ?? null;
      deps.paint({ sessionKey: "s1", toolCallId: "tc", schema: { q: 1 }, rowId: rowId ?? undefined });
      const commented = deps.comment({ taskId: "t", projectId: "p", content: "c", options: ["y"], sessionKey: "s1" });
      expect(await rust("gate", w, rowId)).toEqual(plain({ unattended, row, commented, log }));
    }
  });
  test("sizes as a person reads them", async () => {
    // `humanBytes` is private in Bun: the same expression.
    const human = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`);
    for (const b of [0, 1023, 1024, 1536, 2560, 1048575, 1048576, 1310720, 1835008, 5_000_000, 999_999_999]) same(await rust("humanBytes", b), human(b));
  });
});
