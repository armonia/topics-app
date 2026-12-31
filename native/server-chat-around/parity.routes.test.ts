/**
 * @covers RUSTSRV-05
 * The routes and commands of `chat-around`: the Rust handlers against what Bun's
 * answered on the same inputs (`parity.routes.cases.json`). Collaborators are
 * replaced by the same `world` Bun was given, and Rust must call them in the same
 * order with the same arguments.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.routes.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../recorded";
import { startDriver } from "./driver";

type Json = any;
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
const sorted = (v: Json): Json => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
/** A long answer is held by the hash of the whole of it, key order aside. */
const digest = (v: Json) => Bun.hash(JSON.stringify(sorted(plain(v))).replaceAll(root, "{{root}}")).toString(36);
// --- the harness ---------------------------------------------------------------
const driver = startDriver();
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-routes-")));
const cases = recordedCases(import.meta.path, { root });
/** What Bun answered under this name. */
const was = (key: string) => cases.take(key);
afterAll(() => { driver.stop(); rmSync(root, { recursive: true, force: true }); });

const rust = async (fn: string, ...args: Json[]) => {
  const answer = await driver.ask("routes", fn, ...args);
  if (answer.err) throw new Error(answer.err);
  return answer.ok as Json;
};
const reset = (w: Json) => { world = w; log = []; };

// --- the cases -----------------------------------------------------------------
describe("pure decisions", () => {
  test("command routing", async () => {
    const names = [null, "", "  ", " codex ", "claude-code-team", "claude-code", " x "];
    for (const a of names) {
      expect(await rust("reasoningElsewhereMessage", a)).toEqual(await was(`elsewhere ${a}`));
      for (const b of names) {
        expect(await rust("declaredProviderName", a, b)).toEqual(await was(`declared ${a}|${b}`));
        const table: Json = { codex: "m1", "claude-code": "m2" };
        expect(await rust("fallbackModelFor", a, b, table)).toEqual(await was(`fallback ${a}|${b}`));
      }
    }
  });
  test("clear policy", async () => {
    for (const reset of [false, true]) for (const send of [false, true]) {
      expect(await rust("clearActionFor", reset, send)).toEqual(await was(`clear ${reset} ${send}`));
    }
  });
  test("sub-agent processes", async () => {
    const sessions = [
      { sessionKey: "topic:a:subagent:explore", status: "active" },
      { sessionKey: "topic:a:subagent:", status: "idle", updatedAt: "u" },
      { sessionKey: "subagent", label: "L", createdAt: "c", status: null },
      { sessionKey: "topic:a", status: "active" }, { label: "x" }, { sessionKey: "x:subagent:y", label: "", createdAt: "" },
    ];
    expect(await rust("subagentProcesses", sessions, "NOW")).toEqual(await was("sub-agent processes"));
  });
  test("claude pane argv", async () => {
    const w = { systemPrompt: "be nice \"é\"", paneSettings: { hooks: { a: 1.0 }, effortLevel: "x" }, launchArgs: ["--model", "m"] };
    for (const input of [
      { skipPermissions: false }, { resume: "r", sessionId: "s", skipPermissions: true }, { sessionId: "s", skipPermissions: false, effort: "high" },
      { resume: "", sessionId: "s", launch: { model: "m" }, effort: "low" }, { skipPermissions: true, launch: null, effort: "", mcp: { path: "/c.json", strict: true } },
      { skipPermissions: false, mcp: { path: "/c.json", strict: false } },
    ]) {
      reset(w);
      expect(await rust("claudePaneArgs", input, w)).toEqual(await was(`pane args ${JSON.stringify(input)}`));
    }
  });
  test("deprecated env alias warns once", async () => {
    await rust("resetEnv");
    const warned = await was("deprecated env");
    expect([await rust("warnDeprecatedEnv", "OLD", "NEW"), await rust("warnDeprecatedEnv", "OLD", "NEW")]).toEqual([warned[0]!, null]);
    expect(warned).toHaveLength(1);
  });
  test("where kimi is looked for", async () => {
    expect(await rust("kimiSpec", "/h", "/h/npm")).toEqual(await was("kimi spec"));
  });
  test("google verbs and the digest", async () => {
    for (const m of ["", " ", "list", "LIST", "getProfile", "send", "insert", "schema", "readonly", "delete", " Export "]) expect(await rust("googleCallWrites", m)).toEqual(await was(`google writes [${m}]`));
    for (const parts of [[], ["a", 1, 1.5, null, true], ["é\u2028\"\\", { b: 1, "2": 2 }], [1e21, 1e-7, -0, [["f", 3, "h"]]]]) expect(await rust("payloadDigest", parts)).toEqual(await was(`digest ${JSON.stringify(parts)}`));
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
      expect(await rust("describeSlashFile", file)).toEqual(await was(`describe d${i}`));
    }
    expect(await rust("describeSlashFile", join(root, "none.md"))).toEqual(await was("describe none"));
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
        expect(await rust("slashMenu", w, q)).toEqual(await was(`menu ${provider} ${JSON.stringify(found && [found.from, found.commands.length, found.commands === marked])}`));
      }
    }
  });
});

describe("control tools", () => {
  test("the list", async () => {
    expect(await rust("controlSpecs")).toEqual(await was("control specs"));
  });
  const table: Array<[string, Json, Json]> = [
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
    for (const [i, [name, args, w]] of table.entries()) {
      const out = await was(`control ${i}`);
      // An unwired resolver is asked only to say it is not there.
      const got = await rust("control", { listProjectDirs: [], ...w }, name, args, topic);
      if (w.resolveTab === "unwired") got.log = got.log.filter((l: Json) => l[0] !== "resolveTab");
      expect({ name, args, ...got }).toEqual({ name, args, ...out });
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
          // How often each side reads the topic is its own business.
          const reads = (l: Json[]) => l.filter((e) => e[0] !== "topicById");
          const out = await was(`auto-name ${i} ${r.method ?? "POST"}`);
          const got = await rust("autoName", w, r);
          expect({ i, ...got, log: reads(got.log) }).toEqual({ i, ...out });
        }
      }
    } finally {
      Object.assign(console, quiet);
    }
  });
});

describe("person key", () => {
  const human = { signerHuman: true, pairedOwner: true, rootAnchor: true, registerPasskey: { fingerprint: "aa" } };
  const table: Array<[Json, Json]> = [];
  for (const path of ["/api/person-key", "/api/person-key/approve", "/api/person-key/code", "/api/person-passkey", "/api/other"]) {
    for (const method of ["GET", "POST", "PUT"]) table.push([{}, { path, method }], [human, { path, method }]);
  }
  table.push(
    [human, { path: "/api/person-key/approve", body: '{"fingerprint":"0123456789abcdef"}' }],
    [human, { path: "/api/person-key/approve", body: '{"fingerprint":"0123456789ABCDEF"}' }],
    [human, { path: "/api/person-key/approve", body: "null" }],
    [{ signerHuman: true }, { path: "/api/person-key/approve", body: "{}" }],
    [{ signerHuman: true }, { path: "/api/person-key/code" }],
    [{ signerHuman: true, sendCode: { error: "no channel", status: 501 } }, { path: "/api/person-key/code" }],
    [{ ...human, registerPasskey: { fingerprint: "ff" } }, { path: "/api/person-passkey", body: '{"a":1}' }],
    [{ ...human, approved: true, parsePasskey: { fingerprint: "ab" }, registerPasskey: { fingerprint: "ab" } }, { path: "/api/person-passkey", body: '{"a":1}' }],
    [{ ...human, verifiedPerson: true, registerPasskey: { fingerprint: "ff" } }, { path: "/api/person-passkey", body: '{"a":1}' }],
    [{ ...human, verifiedPerson: true }, { path: "/api/person-passkey/approve", body: '{"fingerprint":"0123456789abcdef"}' }],
    [{ ...human, parsePasskey: { error: "not a passkey", status: 400 } }, { path: "/api/person-passkey", body: "junk" }],
    [{ ...human, registerPasskey: { error: "bad", status: 400 } }, { path: "/api/person-passkey", body: "junk" }],
    [{ signerHuman: true, pairedOwner: true }, { path: "/api/person-passkey" }],
    [{ passkeys: [{ credentialId: "c", rpId: "r", secret: "s" }, { rpId: "r" }] }, { path: "/api/person-passkey", method: "GET" }],
    [{ keyStatus: { enrolled: true, fingerprint: "f", codeChannel: null }, verifiedPerson: true }, { path: "/api/person-key", method: "GET" }],
    [{ signerHuman: true, enroll: { replaced: true } }, { path: "/api/person-key", body: '{"publicKey":"k","code":"1"}' }],
    [{ signerHuman: true, enroll: { error: "needs a code", status: 401 } }, { path: "/api/person-key", body: "[1]" }],
  );
  test("routes", async () => {
    for (const [i, [w, r]] of table.entries()) {
      const out = await was(`person ${i}`);
      expect({ r, ...(await rust("personKey", w, r)) }).toEqual({ r, ...out });
    }
  });
  test("key change and enrol notices", async () => {
    for (const to of ["abc", null]) {
      const change = { type: "person-key:changed", to };
      const said = await was(`person notice ${to}`);
      expect((await rust("personKeyEvents", {}, change, "ffff")).log).toEqual(said);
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
    for (const [i, variant] of variants.entries()) {
      const w = { ...base, ...variant };
      expect(await rust("liveWork", w, { id: "top", sessionKey: "k" })).toEqual(await was(`live work ${i}`));
      expect(await rust("liveChildren", w)).toEqual(await was(`live children ${i}`));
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
        const hashes = await was(`browser ${i} ${path}`);
        for (const [b, body] of bodies.entries()) {
          const got = await rust("browser", w, [{ path, body }, { path, body }]);
          const same = digest(got) === hashes[b];
          expect({ i, path, body, got: same ? null : got }).toEqual({ i, path, body, got: null });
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
  const table: Array<[Json, Json]> = [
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
    for (const [i, [variant, r]] of table.entries()) {
      const w = { ...base, ...variant };
      const out = await was(`outbound ${i}`);
      expect({ i, ...(await rust("outbound", w, r)) }).toEqual({ i, ...out });
    }
  });
  test("what the gate is given", async () => {
    for (const [i, [w, rowId]] of ([
      [{ streaming: { unattended: true, messageId: "m" }, rows: [{ id: "r0", blocks: null }, { id: "r1", blocks: "W", waiting: true }], topicBySession: { id: "t" }, comment: "c", task: { id: "t" } }, "r1"],
      [{ rows: { __throw: "db" }, comment: { __throw: "no" } }, null],
    ] as Array<[Json, Json]>).entries()) {
      const out = await was(`gate ${i}`);
      expect(await rust("gate", w, rowId)).toEqual(out);
    }
  });
  test("sizes as a person reads them", async () => {
    // `humanBytes` is private in Bun: the same expression.
    const human = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`);
    for (const b of [0, 1023, 1024, 1536, 2560, 1048575, 1048576, 1310720, 1835008, 5_000_000, 999_999_999]) expect(await rust("humanBytes", b)).toBe(human(b));
  });
});
