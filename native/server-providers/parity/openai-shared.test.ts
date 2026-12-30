/**
 * @covers RUSTSRV-05
 * The pieces the providers share, in `src/openai`, against what Bun's
 * `handoff`, `prompt-cache`, `partial-tool-input`, `ask-user-detector`,
 * `background-probes` and endpoint sync answered on the same inputs, recorded in
 * `openai-shared.cases.json`.
 */
<<<<<<< HEAD
import { afterAll, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { recordedCases } from "../../recorded";
import { caseKey, startDriver } from "./harness";
=======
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
>>>>>>> origin/main

const cases = recordedCases(import.meta.path);
const driver = startDriver();
afterAll(() => driver.stop());

async function same(op: string, input: unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...cases.take<object>(caseKey(op, input)) });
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
      for (const open of [false, true]) await same("openai.partial", { buf, open });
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
      await same("openai.promptCache", { params, mode, twice: true });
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
    for (const input of inputs) await same("openai.askUser", { name, input });
  }
});

describe("handoff", () => {
  type Turn = { role: string; content: string; toolCalls?: unknown };
  const u = (content: string): Turn => ({ role: "user", content });
  const tc = (id: string, over: Record<string, unknown> = {}) => ({ id, name: "stay_search", args: { place: "Barcelona \u00e8" }, status: "success", contentOffset: 0, ...over });

  /** Rust on what Bun's compaction answered (the script), held to what Bun then said. */
  async function sameHandoff(thread: Turn[], budget?: number, rows?: number) {
    // The script repeats the thread's long results: kept gzipped.
    const bun = cases.take<{ script: string; text: string | null; budgets: number[] }>(caseKey("openai.handoff", { thread, budget, rows }));
    const script = JSON.parse(gunzipSync(Buffer.from(bun.script, "base64")).toString());
    expect(await driver.ask("openai.handoff", { script, budget, rows })).toEqual({ ok: { text: bun.text, budgets: bun.budgets, rows: [rows ?? 1] } });
    return bun.text;
  }

  test("tool calls, results, errors and nothing at all", async () => {
    await sameHandoff([]);
    await sameHandoff([u("breve"), { role: "assistant", content: "ok" }, u("nuovo")]);
    await sameHandoff([
      u("trova"),
      { role: "assistant", content: "Cerco.Trovati.", toolCalls: [tc("t1", { result: "a\nb\r\nc\u2028d\n", contentOffset: 6 }), tc("t2", { status: "error", result: "è".repeat(3000) }), tc("t3", { args: { big: "x".repeat(900) }, result: "" })] },
      u("e in centro?"),
    ], undefined, 1);
  });

  test("a long history is cut by budget", async () => {
    const thread: Turn[] = [u("la richiesta iniziale")];
    for (let i = 0; i < 200; i++) {
      thread.push({ role: "assistant", content: `giro ${i}`, toolCalls: [tc(`t${i}`, { result: "x".repeat(4000) })] });
      thread.push(u(`avanti ${i}`));
    }
    thread.push(u("nuovo"));
    for (const budget of [20_000, 5_000, 100]) expect(await sameHandoff(thread, budget)).toContain("read_chat_messages");
  }, 30_000);

  test("renderHandoff with blocks of every kind", async () => {
    const DROPPED = cases.take<string>("DROPPED");
    const turns = [
      { role: "user", content: "vai \n[3 earlier messages of this conversation were removed to fit] \n " },
      { role: "assistant", content: [{ type: "text", text: "" }, { type: "thinking", thinking: "no" }, { type: "tool_use", id: "c1", name: "read_file", input: { b: 1, a: [null] } }, { type: "tool_use" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "one" }, { type: "image" }, { type: "other" }] }, { type: "tool_result", tool_use_id: "nope", is_error: true, content: { a: 1 } }, { type: "tool_result", content: DROPPED }, { type: "tool_result" }] },
      { role: "assistant", content: "   " },
      { role: "assistant", content: [] },
    ];
    for (const opts of [{}, { droppedTurns: 4 }, { shortened: true }, { droppedTurns: 0, shortened: true }]) {
      await same("openai.render", { turns, marker: DROPPED, ...opts });
    }
  });

  test("freshSessionPreamble without the store", async () => {
    const m = (role: string, content: string) => ({ role, content });
    const long = Array.from({ length: 27 }, (_, i) => m(i % 2 ? "assistant" : "user", `turn ${i}\n\n\n\nend`));
    for (const history of [[], [m("system", "SOUL")], [m("system", "SOUL\n\n\n"), m("system", "two"), ...long], [m("user", "ciao"), m("assistant", "ehi")], long]) {
      await same("openai.preamble", { history, script: {} });
    }
  });
});

test("background probes", async () => {
  type Spec = Record<string, unknown>;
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
          await same("openai.background", input);
        }
      }
    }
  }
}, 30_000);

test("the endpoint sync registers what the file declares and drops the rest", async () => {
  const registered = ["openai", "direct-gone", "direct-one", "claude"];
  // What Bun's store read back from the files it had saved.
  const stored = cases.take<{ endpoints: unknown[]; secrets: Record<string, string> }>("endpoint store");
  await same("openai.syncEndpoints", { registered, ...stored });
});
