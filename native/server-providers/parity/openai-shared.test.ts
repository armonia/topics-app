/**
 * @covers RUSTSRV-05
 * The pieces the providers share (`handoff`, `prompt-cache`,
 * `partial-tool-input`, `ask-user-detector`, `background-probes`, the endpoint
 * sync) against `src/openai`, on the same inputs.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectUserInputRequest } from "../../../server/providers/ask-user-detector";
import * as probes from "../../../server/providers/background-probes";
import { syncDirectEndpointProviders } from "../../../server/providers/direct-endpoint-registry";
import { freshSessionPreamble, handoffFromStore, renderHandoff } from "../../../server/providers/handoff";
import * as index from "../../../server/providers/index";
import * as compaction from "../../../server/providers/native/compaction";
import { configureNativeHistorySource, type PersistedTurn } from "../../../server/providers/native/history-rehydrate";
import * as rehydrate from "../../../server/providers/native/history-rehydrate";
import { extractPartialToolArgs, extractPrimaryToolArg } from "../../../server/providers/partial-tool-input";
import { applyPromptCache } from "../../../server/providers/prompt-cache";
import { saveDirectEndpoint, writeEndpointSecret, listDirectEndpoints, readEndpointSecret } from "../../../server/services/direct-endpoint-store";
import { bunAnswer, startDriver } from "./harness";

const driver = startDriver();
afterAll(() => driver.stop());

async function same(op: string, input: unknown, run: () => unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...(await bunAnswer(run)) });
}

test("extractPrimaryToolArg on every cut of real inputs", async () => {
  const inputs = [
    '{"file_path":"src/App.tsx","content":"x"}', '{ "command" : "cat <<EOF\\nline \\"one\\"\\\\ \\u00e8 \\ud83c\\udf89\\nEOF" }',
    '{"description":"d","url":"https://a.test/?q=\\/"}', '{"query":"a","path":"b"}', '{"cmd":""}', '{"pattern":"bad\\x escape"}',
    '{"command":"raw\ttab"}', '{"command":"two\nlines"}', '{"command":"sep\u2028arator\\\u2028x"}', '{"filePath" \u00a0:\ufeff"f"}', '{"other":"x"}', '{"path":5}',
  ];
  for (const whole of inputs) {
    for (let end = 0; end <= whole.length; end++) {
      const buf = whole.slice(0, end);
      // Half a surrogate pair cannot cross to Rust.
      if (/[\ud800-\udbff]$/.test(buf) || /\\ud83c(\\u?[0-9a-f]{0,3})?$/.test(buf)) continue;
      for (const open of [false, true]) await same("openai.partial", { buf, open }, () => extractPrimaryToolArg(buf, { open }));
    }
  }
}, 30_000);

// @covers CHAT-TOOL-19
test("extractPartialToolArgs: the end of a file being written, on every cut", async () => {
  const long = Array.from({ length: 300 }, (_, i) => `riga ${i} \u{1F389} "q"`).join("\n");
  const inputs: Array<[string, string]> = [
    ["Write", JSON.stringify({ file_path: "/a/b.ts", content: "one\n\\two \"content\": \"x\" \u00e8 \u{1F389}\n" })],
    ["write_file", '{"content" : "a\\u00e8\\ud83c\\udf89b","path":"x"}'],
    ["Edit", JSON.stringify({ file_path: "a", old_string: "before\n", new_string: "after\nit" })],
    ["edit_file", JSON.stringify({ path: "a", old: "x", new: "" })],
    ["MultiEdit", JSON.stringify({ file_path: "a", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4" }] })],
    ["comment_task", JSON.stringify({ content: "not a file", path: "p" })],
  ];
  const cuts = inputs.flatMap(([name, whole]) => Array.from({ length: whole.length + 1 }, (_, end) => [name, whole.slice(0, end)] as const));
  const whole = JSON.stringify({ path: "long.txt", content: long });
  for (let end = 1_900; end <= whole.length; end += 397) cuts.push(["write_file", whole.slice(0, end)]);
  // One line longer than what travels has no line to start from.
  cuts.push(["write_file", JSON.stringify({ path: "l", content: `${"\u{1F389}".repeat(1_500)}x\n` })]);
  for (const [name, buf] of cuts) {
    // Half a surrogate pair cannot cross to Rust.
    if (/[\ud800-\udbff]$/.test(buf)) continue;
    await same("openai.partialArgs", { name, buf }, () => extractPartialToolArgs(name, buf));
  }
}, 60_000);

test("applyPromptCache", async () => {
  const mark = { type: "ephemeral", ttl: "5m" };
  const cases: Record<string, unknown>[] = [
    {},
    { system: "", tools: [], messages: [] },
    { system: "S", tools: [{ name: "a", cache_control: mark }, { name: "b" }, { name: "c", defer_loading: true }], messages: [{ role: "user", content: "hi" }] },
    { system: [{ type: "text", text: "1", cache_control: mark }, { type: "text", text: "2" }], messages: [{ role: "user", content: [{ cache_control: mark, type: "text", text: "a" }, { type: "text", text: "b" }] }, { role: "assistant", content: "" }] },
    { tools: [{ name: "d", defer_loading: true }], system: [], messages: [{ role: "user", content: [] }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "a", cache_control: mark }] }, { role: "user", content: "z" }], system: ["string block"], tools: [null, "x", { name: "y" }] },
  ];
  for (const params of cases) {
    for (const mode of [undefined, "conversation", "oneShot"] as const) {
      await same("openai.promptCache", { params, mode, twice: true }, () => {
        const copy = structuredClone(params);
        applyPromptCache(copy as never, { mode });
        applyPromptCache(copy as never, { mode });
        return JSON.stringify(copy);
      });
    }
  }
});

test("detectUserInputRequest", async () => {
  const options = [{ label: "A", description: "d", recommended: true, image: " a.png ", approve_task_ids: [" t1 ", "t1", 3, ""] }, { label: "B", description: 5, recommended: "yes", image: "  " }];
  const question = { question: " Which? ", header: "a header longer than twelve", options, multiSelect: true, images: ["x.png", "", 4, " y ", "z", "w", "v"] };
  const inputs: unknown[] = [
    { questions: [question] }, { questions: [question, question, question, question, question] }, { questions: [] }, { questions: "no" }, {}, null, 5,
    { questions: [null, 3, { question: "  " }, { question: "q", options: [{ label: "only" }] }] },
    { questions: [{ question: "q", options: [{ label: "1" }, { label: "" }, null, { label: "2" }, { label: "3" }, { label: "4" }, { label: "5" }], multiSelect: "true" }] },
    { requestedSchema: null }, { requestedSchema: { type: "object" }, message: "m" }, { requestedSchema: 1, message: 2 }, { message: "no schema" },
  ];
  for (const name of ["AskUserQuestion", "ask_user_question", "mcp__topics__ask_user_question", "x__ask_user_question", "my_ask_user_question", "mcp__server__elicit", "Bash"]) {
    for (const input of inputs) await same("openai.askUser", { name, input }, () => detectUserInputRequest({ name, input }));
  }
});

describe("handoff", () => {
  const u = (content: string): PersistedTurn => ({ role: "user", content });
  const tc = (id: string, over: Record<string, unknown> = {}) => ({ id, name: "stay_search", args: { place: "Barcelona \u00e8" }, status: "success", contentOffset: 0, ...over });

  /** Runs Bun's handoff recording what compaction answered, then Rust on the same answers. */
  async function sameHandoff(thread: PersistedTurn[], budget?: number, rows?: number) {
    configureNativeHistorySource(() => thread);
    const script = { turns: [] as unknown[], compacted: [] as unknown[], estimates: [] as number[], marker: compaction.DROPPED };
    const budgets: number[] = [];
    const { compactToBudget, estimateTokens } = compaction;
    const realRehydrate = rehydrate.rehydrateHistory;
    const spies = [
      spyOn(rehydrate, "rehydrateHistory").mockImplementation((...args) => {
        const turns = realRehydrate(...args);
        script.turns = structuredClone(turns);
        return turns;
      }),
      spyOn(compaction, "compactToBudget").mockImplementation((messages, target) => {
        const result = compactToBudget(messages, target);
        budgets.push(target);
        script.compacted.push(structuredClone(result));
        return result;
      }),
      spyOn(compaction, "estimateTokens").mockImplementation((messages, ...rest) => {
        const used = estimateTokens(messages, ...rest);
        const first = messages[0]?.content;
        if (messages.length === 1 && typeof first === "string" && first.startsWith("# Conversation so far")) script.estimates.push(used);
        return used;
      }),
    ];
    let text: string | null;
    try {
      text = handoffFromStore("s", { budgetTokens: budget, messageRows: rows });
    } finally {
      for (const spy of spies) spy.mockRestore();
      configureNativeHistorySource(null);
    }
    expect(await driver.ask("openai.handoff", { script, budget, rows })).toEqual({ ok: { text, budgets, rows: [rows ?? 1] } });
    return text;
  }

  test("tool calls, results, errors and nothing at all", async () => {
    await sameHandoff([]);
    await sameHandoff([u("breve"), { role: "assistant", content: "ok" }, u("nuovo")]);
    await sameHandoff([
      u("trova"),
      { role: "assistant", content: "Cerco.Trovati.", toolCalls: [tc("t1", { result: "a\nb\r\nc\u2028d\n", contentOffset: 6 }), tc("t2", { status: "error", result: "è".repeat(3000) }), tc("t3", { args: { big: "x".repeat(900) }, result: "" })] as never },
      u("e in centro?"),
    ], undefined, 1);
  });

  test("a long history is cut by budget", async () => {
    const thread: PersistedTurn[] = [u("la richiesta iniziale")];
    for (let i = 0; i < 200; i++) {
      thread.push({ role: "assistant", content: `giro ${i}`, toolCalls: [tc(`t${i}`, { result: "x".repeat(4000) })] as never });
      thread.push(u(`avanti ${i}`));
    }
    thread.push(u("nuovo"));
    for (const budget of [20_000, 5_000, 100]) expect(await sameHandoff(thread, budget)).toContain("read_chat_messages");
  }, 30_000);

  test("renderHandoff with blocks of every kind", async () => {
    const turns = [
      { role: "user", content: "vai \n[3 earlier messages of this conversation were removed to fit] \n " },
      { role: "assistant", content: [{ type: "text", text: "" }, { type: "thinking", thinking: "no" }, { type: "tool_use", id: "c1", name: "read_file", input: { b: 1, a: [null] } }, { type: "tool_use" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "one" }, { type: "image" }, { type: "other" }] }, { type: "tool_result", tool_use_id: "nope", is_error: true, content: { a: 1 } }, { type: "tool_result", content: compaction.DROPPED }, { type: "tool_result" }] },
      { role: "assistant", content: "   " },
      { role: "assistant", content: [] },
    ];
    for (const opts of [{}, { droppedTurns: 4 }, { shortened: true }, { droppedTurns: 0, shortened: true }]) {
      await same("openai.render", { turns, marker: compaction.DROPPED, ...opts }, () => renderHandoff(turns as never, opts));
    }
  });

  test("freshSessionPreamble without the store", async () => {
    configureNativeHistorySource(null);
    const m = (role: string, content: string) => ({ role, content });
    const long = Array.from({ length: 27 }, (_, i) => m(i % 2 ? "assistant" : "user", `turn ${i}\n\n\n\nend`));
    for (const history of [[], [m("system", "SOUL")], [m("system", "SOUL\n\n\n"), m("system", "two"), ...long], [m("user", "ciao"), m("assistant", "ehi")], long]) {
      await same("openai.preamble", { history, script: {} }, () => freshSessionPreamble("s", history as never));
    }
  });
});

test("background probes", async () => {
  type Spec = Record<string, unknown>;
  const boom = () => { throw new Error("probe"); };
  function bunProbe(spec: Spec) {
    const aborted: string[] = [];
    const get = (method: string, key?: string) => {
      let value = spec[method] as unknown;
      if (key !== undefined && value && typeof value === "object") value = (value as Spec)[key];
      return value === "throw" ? boom() : value;
    };
    const p: Spec = { aborted };
    for (const method of ["attentionBackground", "hasTaskWork", "backgroundState", "backgroundWorkDetail"]) if (method in spec) p[method] = (k: string) => get(method, k);
    if ("backgroundSessionKeys" in spec) p.backgroundSessionKeys = () => get("backgroundSessionKeys");
    if ("hasBackgroundWork" in spec) p.hasBackgroundWork = (k: string) => (aborted.includes(k) && spec.abortClears !== false ? false : get("hasBackgroundWork", k));
    if ("abort" in spec) p.abort = async (k: string) => { if (spec.abort === "throw") boom(); aborted.push(k); };
    return p;
  }
  const detail = { tasks: [{ id: "1", label: "build" }], lastSignalAt: 42 };
  const broken: Spec = { hasBackgroundWork: "throw", hasTaskWork: "throw", backgroundState: "throw", backgroundWorkDetail: "throw", backgroundSessionKeys: "throw", attentionBackground: "throw" };
  const worker: Spec = {
    hasBackgroundWork: { a: true, b: true }, hasTaskWork: { a: true }, backgroundState: { a: "running", b: "none" },
    backgroundWorkDetail: { a: detail, b: { tasks: [], lastSignalAt: 7 } }, backgroundSessionKeys: ["a", "b"], abort: "ok",
    attentionBackground: { a: { tasks: { t: {} }, count: 1, kinds: ["bash"] }, b: { tasks: {}, count: 0, kinds: [] } },
  };
  const lists: Spec[][] = [
    [], [{}], [broken, worker], [worker], [{ ...worker, abort: "throw" }], [{ ...worker, abortClears: false }],
    [{ hasBackgroundWork: { a: true } }, worker], [{ attentionBackground: { a: { tasks: {}, count: 0, kinds: [] } } }, worker],
  ];
  const topics = { a: { id: "ta", sessionKey: "a" }, b: { id: "tb", sessionKey: "b" }, c: { id: "tc", sessionKey: "c" }, d: { id: "td", sessionKey: null } };
  const commandSets = [undefined, { sessions: ["c", "a", "d", "zz"], tasks: { a: [{ id: "cmd" }], c: [{ id: "run" }] } }, { sessions: "throw", tasks: {} }, { sessions: ["a", "c"], tasks: { a: "throw", c: [] } }];
  const turnSets = [[], [{ topicId: "ta", sessionKey: "a", state: "streaming" }], [{ topicId: "tc", sessionKey: "c", state: "waiting", awaitingSince: 5 }]];
  for (const specs of lists) {
    for (const commands of commandSets) {
      for (const turns of turnSets) {
        for (const [sessionKey, reason] of [["a", "user"], ["b", "superseded"], ["b", "watchdog"]] as const) {
          const input = { probes: specs, commands: commands ?? null, turns, sessionKey, reason, topics };
          const spy = spyOn(index, "registeredProviders");
          const use = () => { const list = specs.map(bunProbe); spy.mockImplementation((() => list) as never); };
          const work = commands && {
            sessions: () => (commands.sessions === "throw" ? boom() : commands.sessions),
            tasks: (k: string) => { const t = (commands.tasks as Spec)[k]; return t === "throw" ? boom() : (t ?? []); },
          };
          try {
            use();
            const answer: Spec = {
              has: probes.sessionHasBackgroundWork(sessionKey),
              state: probes.sessionBackgroundState(sessionKey),
              hold: probes.stallBackgroundHold(sessionKey)(),
              sessions: probes.sessionsWithBackgroundWork(),
              detail: probes.sessionBackgroundDetail(sessionKey),
              attention: probes.sessionAttentionBackground(sessionKey),
              rows: probes.withBackgroundWork(turns as never, (k) => (topics as never)[k], work as never),
            };
            use();
            let stopped = false;
            answer.stop = await probes.stopBackgroundOnly(sessionKey, reason, () => { stopped = true; });
            answer.stopped = stopped;
            await same("openai.background", input, () => answer);
          } finally {
            spy.mockRestore();
          }
        }
      }
    }
  }
}, 30_000);

test("the endpoint sync registers what the file declares and drops the rest", async () => {
  const root = mkdtempSync(join(tmpdir(), "endpoints-"));
  try {
    saveDirectEndpoint({ id: "one", label: "One", baseUrl: "http://127.0.0.1:1/v1", auth: "bearer" }, root);
    saveDirectEndpoint({ id: "two", label: "Two", baseUrl: "http://127.0.0.1:2/v1", auth: "none" }, root);
    saveDirectEndpoint({ id: "bare", label: "Bare", baseUrl: "http://127.0.0.1:3/v1", auth: "bearer" }, root);
    writeEndpointSecret("one", "secret", root);
    writeEndpointSecret("two", "ignored", root);
    const registered = ["openai", "direct-gone", "direct-one", "claude"];
    const endpoints = listDirectEndpoints(root);
    const secrets = Object.fromEntries(endpoints.flatMap((e) => { const s = readEndpointSecret(e.id, root); return s ? [[e.id, s]] : []; }));
    await same("openai.syncEndpoints", { registered, endpoints, secrets }, () => {
      const log: unknown[] = [];
      const wanted = syncDirectEndpointProviders({
        listProviders: () => registered.map((name) => ({ name })),
        registerProvider: (c) => log.push(["register", c.endpoint.id, c.token ?? null]),
        removeProvider: (name) => log.push(["remove", name]),
      }, root);
      return { wanted, log };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
