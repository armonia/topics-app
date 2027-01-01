/**
 * @covers RUSTSRV-05
 * Group g1 of the shared crate, Rust against Bun: the same inputs into both.
 *
 *   bun test ./parity/g1.test.ts     (from native/server-shared)
 *
 * The `shared/*` functions and types are read live; what only the Bun server
 * declared is recorded in `g1.cases.json`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { CODICI_ACCOUNT } from "../../../shared/account";
import * as home from "../../../shared/agent-home";
import * as identity from "../../../shared/agent-identity";
import { isAgentOwnedTopic } from "../../../shared/agent-owned";
import * as direct from "../../../shared/direct-endpoints";
import { FALLBACK_ENGINES } from "../../../shared/fallback-engines";
import * as goals from "../../../shared/goal-types";
import * as pricing from "../../../shared/model-pricing";
import * as maker from "../../../shared/modelMaker";
import * as merge from "../../../shared/modelMergeKey";
import { providerLabel } from "../../../shared/provider-labels";
import { SUBAGENT_MODELS } from "../../../shared/subagent-models";
import { recordedCases } from "../../recorded";
import { bunSide, startDriver, type Answer } from "./harness";
import { declarations, fieldsOf, interfaceFields, ofType, ROOT, stringArray, variants, type Field, type Mode } from "./g1-samples";
import { bunShared } from "../../bun-shared";

const { isFallbackEngine } = bunShared(import.meta.path, "fallback-engines");
const { SUBAGENT_EFFORTS } = bunShared(import.meta.path, "subagent-models");
const action = bunShared(import.meta.path, "agent-action");
const wait = bunShared(import.meta.path, "agent-wait-cap");
const claude = bunShared(import.meta.path, "claude-model-id");
const author = bunShared(import.meta.path, "comment-author");
const connections = bunShared(import.meta.path, "connections");
const createdBy = bunShared(import.meta.path, "created-by");
const effort = bunShared(import.meta.path, "effort");
const free = bunShared(import.meta.path, "free-models");
const types = bunShared(import.meta.path, "types");

/** The types the Bun server declared (`server/types.ts`): their samples and field lists are recorded in `g1.cases.json`. */
const SERVER_OWNED = new Set(["StoredMessage", "ThreadLoadOpts", "ThreadSkeletonNode", "ActiveStream", "StreamRetryInfo", "MessageEndReason", "TopicsFilter", "AgentToolsSettings", "FriendshipEdge"]);
const cases = recordedCases(import.meta.path);
const sampleOf = (name: string, mode: Mode): unknown =>
  SERVER_OWNED.has(name) ? cases.take(`sample ${name} ${mode}`) : ofType(name, mode);

let driver: ReturnType<typeof startDriver>;
beforeAll(() => { driver = startDriver(); }, 600_000);
afterAll(() => driver?.stop());

/** Every input through both; the failures are listed together. */
async function same(fn: string, inputs: unknown[][], bun: (...args: any[]) => unknown) {
  const differences: unknown[] = [];
  for (const args of inputs) {
    const rust = await driver.call(fn, ...args);
    // A `null` argument on the wire is Bun's `undefined` or `null`.
    const expected: Answer = bunSide(() => bun(...args.map((a) => (a === null ? undefined : a))));
    if (!Bun.deepEquals(rust, expected, true)) differences.push({ args, rust, bun: expected });
  }
  expect(differences.slice(0, 10)).toEqual([]);
  expect(inputs.length).toBeGreaterThan(0);
}

/** The functions whose Rust answer is already the string `JSON.stringify` writes. */
const written = (run: (...args: any[]) => unknown) => (...args: any[]) => {
  const value = run(...args);
  return value === null || value === undefined ? null : JSON.stringify(value);
};

// ── random strings ──────────────────────────────────────────────────────────
let seed = 20261224;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const PIECES = [
  "a", "B", "e", "é", "È", "İ", "ß", "ﬁ", "0", "1", "5", "20251001", "-", "_", ".", ":", "/", "\\", "@", "[", "]", "(", ")", "*", "#",
  " ", "  ", "\t", "\n", "\r", "\u00a0", "\ufeff", "\u2028", "\u0085", "😀", "claude", "opus", "sonnet", "haiku", "fable", "mythos",
  "gpt", "o3", "mini", "latest", "anthropic", "us", "v1", "topics", "jcode", "free", "auto", "agent", "guest", "user", "mcp", "__",
  "tool", "exa", "browser", "name", "Name", "**", "# ", "- ", "id", "`", "merge", "docs", "test", "security", "jarvis", "private",
];
const noise = (count: number, pieces = PIECES) =>
  Array.from({ length: count }, () => Array.from({ length: 1 + random(7) }, () => pieces[random(pieces.length)]).join(""));
const one = (values: unknown[]) => values.map((v) => [v]);

// ── closed unions and constants ─────────────────────────────────────────────
describe("unions and constants", () => {
  test("every closed union writes the strings of the TypeScript", async () => {
    const rust = (await driver.call("types.unions")) as { ok: Record<string, string[]> };
    const declared = (name: string) => variants((declarations.get(name) as ts.TypeAliasDeclaration).type)
      .map((t) => ((t as ts.LiteralTypeNode).literal as ts.StringLiteral).text);
    const literals = (name: string) => (SERVER_OWNED.has(name) ? cases.take<string[]>(`literals ${name}`) : declared(name));
    const arrays: Record<string, readonly string[]> = {
      OutputLanguage: types.OUTPUT_LANGUAGES, DiscordDetailLevel: types.DISCORD_DETAIL_LEVELS, AgentRuntime: types.AGENT_RUNTIMES,
      GoalStatus: goals.GOAL_STATUSES, GoalStepStatus: goals.GOAL_STEP_STATUSES, GoalLoopState: goals.GOAL_LOOP_STATES,
      TurnEndCause: stringArray("shared/ws-outbound.ts", "STOP_CAUSES"), CodiceAccount: CODICI_ACCOUNT,
      AgentAction: action.AGENT_ACTIONS, FallbackEngine: FALLBACK_ENGINES,
    };
    for (const [name, values] of Object.entries(rust.ok)) {
      const expected = arrays[name]
        ?? (name === "AgentAction" ? action.AGENT_ACTIONS : literals(name));
      expect([name, values]).toEqual([name, [...expected]]);
    }
    expect(Object.keys(rust.ok).length).toBe(24);
  });

  test("constants", async () => {
    const expected = {
      DEFAULT_AGENT_RUNTIME: types.DEFAULT_AGENT_RUNTIME, SEND_NOW_STOP_CAUSE: types.SEND_NOW_STOP_CAUSE, MAIN_AGENT: home.MAIN_AGENT,
      AGENT_WAIT_WINDOW_MINUTES: wait.AGENT_WAIT_WINDOW_MINUTES, AGENT_WAIT_STREAK_CAP: wait.AGENT_WAIT_STREAK_CAP,
      CLAUDE_NEWEST: Object.values(claude.CLAUDE_NEWEST), AGENT_AUTHOR_PREFIX: author.AGENT_AUTHOR_PREFIX,
      GUEST_AUTHOR_PREFIX: author.GUEST_AUTHOR_PREFIX, UNKNOWN_AGENT_ID: author.UNKNOWN_AGENT_ID,
      UNIDENTIFIED_AGENT_ID: author.UNIDENTIFIED_AGENT_ID, CONNECTION_EARLY_RENEW_MS: connections.CONNECTION_EARLY_RENEW_MS,
      CONNECTION_MAX_RENEW_AGE_MS: connections.CONNECTION_MAX_RENEW_AGE_MS, CONNECTION_ROUND_MS: connections.CONNECTION_ROUND_MS,
      CREATED_BY_HUMAN: createdBy.CREATED_BY_HUMAN, API_CALLER_CREATED_BY: createdBy.API_CALLER_CREATED_BY,
      UNOWNED_BACKLOG_MS: createdBy.UNOWNED_BACKLOG_MS, EFFORT_TIERS: effort.EFFORT_TIERS,
      CODEX_REASONING_EFFORTS: effort.CODEX_REASONING_EFFORTS, MUSE_REASONING_EFFORTS: effort.MUSE_REASONING_EFFORTS,
      SUBAGENT_MODELS, SUBAGENT_EFFORTS, FIXED_MAKERS: maker.FIXED_MAKERS, MAKER_LABELS: maker.MAKER_LABELS,
      FREE_ENDPOINT_ID: free.FREE_ENDPOINT_ID, FREE_RUNTIME: free.FREE_RUNTIME, FREE_MODELS: free.FREE_MODELS,
      DEFAULT_FREE_MODEL: free.DEFAULT_FREE_MODEL, FREE_AUTO_SELECTION: free.FREE_AUTO_SELECTION,
      FREE_GATE_MAX_REJECTIONS: free.FREE_GATE_MAX_REJECTIONS, FREE_GATE_REJECT_MARK: free.FREE_GATE_REJECT_MARK,
      FREE_GATE_FALLBACK_MARK: free.FREE_GATE_FALLBACK_MARK, DIRECT_PROVIDER_PREFIX: direct.DIRECT_PROVIDER_PREFIX,
      STANDARD_CACHE_READ: pricing.STANDARD_CACHE_READ, AGENT_ID_SHORT_CHARS: author.AGENT_ID_SHORT_CHARS,
    };
    expect(await driver.call("types.constants")).toEqual({ ok: JSON.parse(JSON.stringify(expected)) });
  });
});

// ── serde round trips ───────────────────────────────────────────────────────
const STRUCTS = [
  "DiscordActivity", "DiscordPresenceStatus", "ProfileStats", "ToolPermissionRequest", "ToolPermissionOutcome", "PresenceTab", "ToolGrant",
  "ApprovableCardView", "AskUserQuestionItem", "ProviderRequirement", "ProviderSnapshotEntry", "ModelInfo", "ProvidersSnapshot",
  "ClaudeSessionError", "AcpUsageUpdate", "TurnCostProbe", "SessionCostProbe", "WSProvidersSnapshotMessage", "ToolCall", "WakeEvent",
  "SubagentResultCard", "Topic", "Project", "Worktree", "Machine", "TopicsFilter", "TopicsData", "Checkpoint", "ProviderChatMessage",
  "StoredCompactionMarker", "ClaudeSessionState", "TopicGoal", "WSGoalUpdatedMessage", "StoredMessage", "ThreadLoadOpts",
  "ThreadSkeletonNode", "StreamRetryInfo", "ActiveStream", "AccountState", "AgentStartCapabilityContract", "AgentToolsInventory",
  "AgentToolsSettings", "HealthProblem", "RegistryIssue", "ConnectionRow", "PublicConnection", "ConnectionRequest", "FriendshipEdge",
  "ProfilePrivacy", "FollowCounts", "DirectEndpointConfig", "DirectEndpointView", "DirectEndpointInput",
];
const UNIONS = ["UserInputSchema", "ToolUserResponse", "ToolCallDetail", "ContentBlock"];

async function roundTrip(name: string, value: unknown) {
  const rust = await driver.call("types.round_trip", name, value);
  return { rust, bun: { ok: JSON.stringify(value) } };
}

describe("types round-trip byte for byte as JSON.stringify writes them", () => {
  for (const name of STRUCTS) {
    test(name, async () => {
      for (const mode of ["full", "min", "null"] as Mode[]) {
        for (let i = 0; i < 6; i++) {
          const { rust, bun } = await roundTrip(name, sampleOf(name, mode));
          expect(rust).toEqual(bun);
        }
      }
    });
  }

  for (const name of UNIONS) {
    test(`${name}, every variant`, async () => {
      const decl = declarations.get(name) as ts.TypeAliasDeclaration;
      const { sample } = await import("./g1-samples");
      for (const variant of variants(decl.type)) {
        for (const mode of ["full", "min", "null"] as Mode[]) {
          const { rust, bun } = await roundTrip(name, sample(variant, mode));
          expect(rust).toEqual(bun);
        }
      }
    });
  }

  test("UnreadData and ReattachedPartial", async () => {
    const unread = { "t-b": { lastReadAt: "x", unreadCount: 2 }, "7": { lastReadAt: "y", unreadCount: 0 } };
    const partial = { ...(sampleOf("StoredMessage", "full") as object), reusedBody: true };
    for (const [name, value] of [["UnreadData", unread], ["ReattachedPartial", partial]] as const) {
      const { rust, bun } = await roundTrip(name, value);
      expect(rust).toEqual(bun);
    }
  });

  test("keys and variants the types do not name are kept", async () => {
    const cases: [string, unknown][] = [
      ["ToolCall", { id: "1", name: "n", args: {}, later: { x: 1 } }],
      ["ContentBlock", { kind: "from-a-newer-build", anything: [1] }],
      ["ContentBlock", { kind: "text", text: "a", later: null }],
      ["ToolCallDetail", { type: "hologram", url: "u" }],
      ["UserInputSchema", { kind: "other" }],
      ["Topic", { ...(ofType("Topic", "min") as object), later: 1 }],
    ];
    for (const [name, value] of cases) {
      const { rust, bun } = await roundTrip(name, value);
      expect(rust).toEqual(bun);
    }
  });

  /** A field the Rust struct lacks would swallow any value: a wrong one must be refused. */
  test("every declared field is a typed field of its struct", async () => {
    const untyped = new Set(["unknown", "UserInputSchema", "ToolUserResponse", "ToolCallDetail", "ContentBlock[]", "ViewSpec"]);
    const missing: string[] = [];
    /** Every field a struct's declaration names, with the text of its type. */
    const declaredFields = (name: string): Array<[string, string]> => {
      const decl = declarations.get(name)!;
      let fields: Field[];
      if (ts.isInterfaceDeclaration(decl)) fields = interfaceFields(decl);
      else if (ts.isTypeLiteralNode(decl.type)) fields = fieldsOf(decl.type.members);
      else return [];
      return fields.map((field) => [field.name, field.type.getText()]);
    };
    for (const name of STRUCTS) {
      const fields = SERVER_OWNED.has(name) ? cases.take<Array<[string, string]>>(`fields ${name}`) : declaredFields(name);
      if (!fields.length) continue;
      const value = sampleOf(name, "full") as Record<string, unknown>;
      for (const [field, type] of fields) {
        const text = type.replace(/ \| null$/, "");
        if (untyped.has(text) || !(field in value)) continue;
        const wrong = typeof value[field] === "object" ? 12345 : { wrong: [] };
        const rust = await driver.call("types.round_trip", name, { ...value, [field]: wrong });
        // A map takes an object of its value type only, so `{wrong: []}` is refused there too.
        if (!("error" in rust)) missing.push(`${name}.${field}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("wrong values are refused, not guessed", async () => {
    expect("error" in (await driver.call("types.round_trip", "GoalStep", {}))).toBe(true);
    expect("error" in (await driver.call("types.round_trip", "Topic", { id: 1 }))).toBe(true);
  });
});

test("isAwaitingHuman", async () => {
  await same("types.is_awaiting_human", one(["pending", "running", "waiting_for_input", "awaiting_permission", "success", "error", null]),
    types.isAwaitingHuman);
});

// ── agent-action ────────────────────────────────────────────────────────────
/** The names of `shared/agent-action.test.ts`, read from the file. */
const ACTION_NAMES = [...readFileSync(join(ROOT, "shared/agent-action.test.ts"), "utf8").matchAll(/\['([^']+)', '\w+'\]/g)].map((m) => m[1]!);

describe("agent-action", () => {
  const names = [...ACTION_NAMES, "", "   ", "mcp__", "mcp__x__", "SomethingNew", "pwd", "ls", "TOOL.Bash", "tool: ls -la", "tool.tool.x",
    "toolé", "a\u00a0b", "a\u0085b", "a\ufeffb", "search", "mcp__x__search", "mcp__gateway__exa__anything", "____", "Web_Search",
    "browser", "mcp__chromium__x", "mcp__İ__read", ...noise(500)];

  test("classifyToolAction", async () => {
    await same("agent_action.classify_tool_action", names.map((n) => [n, false]), (n, c) => action.classifyToolAction(n ?? "", { command: c }));
    await same("agent_action.classify_tool_action", [["pwd", true], ["", true]], (n, c) => action.classifyToolAction(n ?? "", { command: c }));
  });

  test("isToolWaitName", async () => {
    await same("agent_action.is_tool_wait_name",
      one([...names, null, "wait_for_process", "mcp__topics__wait_for_agent", "tool.wait-for-condition", "wait_for_you"]),
      action.isToolWaitName);
  });

  test("isCommandCall and isAgentAction", async () => {
    await same("agent_action.is_command_call",
      [["pwd", { command: "pwd" }], [" pwd ", { command: "pwd\n" }], ["Bash", { command: "ls -la" }], ["pwd", null], ["pwd", { command: "" }],
        [null, { command: "pwd" }], ["pwd", { command: 3 }], ["pwd", ["pwd"]], ["pwd", "pwd"], ["", { command: "" }], [" ", { command: " " }]],
      (n, a) => action.isCommandCall(n, a));
    await same("agent_action.is_agent_action", one([...action.AGENT_ACTIONS, "search", "", 1, {}, null]), action.isAgentAction);
  });

  test("streamFrameAction", async () => {
    const kinds = ["stream:start", "stream:thinking_start", "stream:thinking_chunk", "stream:content_chunk", "stream:tool_call",
      "stream:tool_result", "stream:tool_permission_required", "stream:tool_user_input_required", "stream:tool_permission_resolved",
      "stream:error", "stream:end", "stream:usage", "stream:alive", "stream:tool_update", ""];
    const calls = [undefined, {}, { name: "Bash" }, { name: "pwd", args: { command: "pwd" } }, { name: "pwd" }, { args: { command: "" } }];
    const frames = kinds.flatMap((type) => calls.flatMap((toolCall) => [false, true].map((late) => ({ type, late, toolCall }))));
    const inputs = frames.flatMap((f) => [[JSON.parse(JSON.stringify(f)), null], [JSON.parse(JSON.stringify(f)), "edit"]]);
    await same("agent_action.stream_frame_action", inputs, action.streamFrameAction);
  });
});

// ── agent-home, agent-identity, agent-owned, wait cap ───────────────────────
test("agent-home", async () => {
  const paths = [null, "", "agents", "/h/.topics/agents", "/h/.topics/agents/", "/h/.topics/agents/gtm", "/h/.topics/agents/gtm/x/y",
    "C:\\Users\\x\\.topics\\agents\\jarvis\\a", "/h/.topics/agents//x", "/h/.topics/agentsx/a", "/h/.topics/agents/a///",
    "/x/.topics/agents/a/.topics/agents/b", ".topics/agents/a", ...noise(200, ["/", "\\", ".topics", "agents", "a", "gtm", "é"])];
  await same("agent_home.agent_of_path", one(paths), home.agentOfPath);
  await same("agent_home.is_agent_path", one(paths), home.isAgentPath);
  const names = ["jarvis", "gtm", "zeno", "", "Visione", "  VISIONE\u00a0", "JARVIS", "nobody", "\n", "İ"];
  await same("agent_home.agent_name", one(names), home.agentName);
  await same("agent_home.agent_id_of_name", one([...names, null]), home.agentIdOfName);
});

test("agent-identity: parse and write, fields and heading formats", async () => {
  const fields = "# IDENTITY.md - Who Am I?\n\n- **Name:** Alpha\n- **Creature:** the one who keeps the books\n- **Vibe:** dry\n\nRules.\n";
  const texts = [fields, fields.replace("Alpha", "Beta (id `b2`)"), "# Gamma\nAnswers the line\n\nNotes.\n", "# Gamma\n\nAnswers\n", "",
    "   \n", "# Only\n", "# Only\n## Sub\ntext\n", "no heading\n", "  # Indented\r\nJob\r\n", "- **Name:** A\r\n- **Role:** r\r\n",
    "* **Name:**   (id x)\n**Job:** j", "**Name:**\n**Creature:**\n", "- **Name:** X (ID 3)  \n", "- **Name:** (id a) Y (id b)\n",
    "- **Name:** Z\n", "x\n\n  - **Name:** n\n- **Job:** j\n- **Role:** r\n", "- **Name:** a\u2028- **Job:** b\u2029tail",
    "x\r**Name:** cr\ry", "\ufeff# Bom\njob", "text **Name:** not a field\n# H\nj",
    ...noise(300, ["\n", "\r", "- ", "**", "Name:", "Job:", "Creature:", "Role:", "# ", "a", " ", "(id ", ")", "é", "\u2028", "*"])];
  await same("agent_identity.parse_identity", one(texts), identity.parseIdentity);
  const changes = [{}, { name: "Delta" }, { job: "Runs $1 $& nights" }, { name: "N", job: "J" }, { name: "", job: "" }];
  await same("agent_identity.write_identity", texts.flatMap((t) => changes.map((c) => [t, c])), identity.writeIdentity);
});

test("agent-owned", async () => {
  const topics = [null, {}, { subagentOf: "s" }, { subagentOf: "" }, { parentId: "p" }, { parentId: null }, { mcpPolicy: "bridge-only" },
    { mcpPolicy: "other" }, { subagentOf: null, parentId: "", mcpPolicy: null }];
  await same("agent_owned.is_agent_owned_topic", one(topics), isAgentOwnedTopic);
});

test("agent wait window", async () => {
  await same("agent_wait_cap.agent_wait_window_minutes", one([-5, 0, 1, 2, 3, 4, 5, 100, 1.5, 2.000001, 0.5, 4.5, 1e21]),
    wait.agentWaitWindowMinutes);
});

// ── claude-model-id and prices ──────────────────────────────────────────────
const MODELS = [
  "claude-fable-5-2", "claude-fable-5-1", "claude-mythos-5-1", "claude-fable-5", "claude-mythos-5", "claude-opus-5-6", "claude-opus-5-5",
  "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5",
  "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5", "claude-opus-4-5", "claude-opus-4-1", "claude-sonnet-4-5",
  "claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-3-7-sonnet", "claude-3-5-haiku", "gpt-4o", "gpt-4o-mini", "gpt-o3",
  "gpt-o3-mini", "claude-opus-5-5[1m]", "claude-opus-5[1m] ", "claude-3-7-sonnet-20250219", "claude-3-5-haiku-20241022",
  "gpt-4o-2024-08-06", "openai/gpt-4o", "azure/gpt-4o", "claude-haiku-4-5@20251001", "claude-haiku-4-5-20251001",
  "anthropic/claude-haiku-4.50", "anthropic/claude-haiku-4.5", "vendor/gpt-4.5", "gpt-4.1", "claude-opus-99-inesistente",
  "claude-sonnet-99-inesistente", "claude-haiku-99-inesistente", "claude-opus-5-7", "claude-sonnet-6", "claude-mythos-6", "claude-opus-3",
  "claude-code:claude-opus-5-5", "topics:claude-sonnet-5-5", "openrouter/anthropic/claude-sonnet-4.5:nitro",
  "us.anthropic.claude-opus-4-5-v1:0", "anthropic.claude-sonnet-4-5", "claude-sonnet-4.5", "claude-opus-4.8.1", "claude-opus-4.8-20260101",
  "claude-fable-5.1[1m]", "o3", "o3-mini", "my-o3-mini-model", "opus", "best-haiku", "mythos", "fable-x", "llama3.3:70b", "gpt-oss:20b", "",
  "  CLAUDE-OPUS-5-5  ", "claude-opus-5-5\n", "claude-opus-05-5", "claude-opus-5-05", "claude-opus-100-1", "claude-opus-5-6-20261221",
  "claude-opus-5-5-2026100", "a\nb/claude-opus-5", "a\n/claude-opus-5", "claude-opus-5-5 [1m]", "claude-opus-5-5[1m]\u00a0",
];
const WRAP = ["", "claude-code:", "openrouter/", "us.anthropic.", "[1m]", "-v1:0", ":batch", "@20250514", "-20251001", ".5", "-9", " "];
const MODEL_NOISE = noise(600, ["claude", "-", "opus", "sonnet", "haiku", "fable", "mythos", "5", "6", "4", "3", ".", "-", "/", ":", "[1m]",
  "gpt", "o3", "mini", "4o", "@", "20251001", "v1", "anthropic.", "us.", " ", "topics:", "\n"]);

describe("claude-model-id", () => {
  const ids = [...MODELS, ...MODEL_NOISE, "claude-opus-4-5-20251001[1m]", "claude-haiku-4", "CLAUDE-HAIKU-4-5[200k]", "claude-opus-5-5-5"];
  test("parse", async () => {
    await same("claude_model_id.parse_claude_model_id", one(ids), claude.parseClaudeModelId);
  });
  test("newest of a family and newer than the table", async () => {
    const tables = [[], MODELS, ["claude-opus-5-6", "claude-opus-5-6-20261221", "claude-opus-5", "gpt-4o"]];
    const families = ["opus", "sonnet", "haiku", "fable", "mythos"];
    await same("claude_model_id.newest_key_of_family", families.flatMap((f) => tables.map((t) => [f, t])), claude.newestKeyOfFamily);
    await same("claude_model_id.newer_than_table_key", ids.slice(0, 200).flatMap((id) => tables.map((t) => [id, t])), claude.newerThanTableKey);
  });
});

describe("model-pricing", () => {
  const ids = [...MODELS, ...MODELS.flatMap((m) => [m + WRAP[random(WRAP.length)], WRAP[random(WRAP.length)] + m]), ...MODEL_NOISE];
  test("modelPrice and ownModelPrice", async () => {
    await same("model_pricing.model_price", one(ids), written(pricing.modelPrice));
    await same("model_pricing.own_model_price", one(ids), written(pricing.ownModelPrice));
  });
  test("cacheReadRate", async () => {
    await same("model_pricing.cache_read_rate", one([...ids.slice(0, 200), null]), pricing.cacheReadRate);
  });
  test("ratesForPrompt", async () => {
    const inputs = ["claude-haiku-5-5", "claude-opus-5-5", "claude-opus-4-7", "claude-sonnet-5"].flatMap((m) =>
      [0, 99_999, 100_000, 100_001, 1e9].flatMap((n) => [[m, n, false], [m, n, true]]));
    await same("model_pricing.rates_for_prompt", inputs, (m, n, fast) => JSON.stringify(pricing.ratesForPrompt(pricing.modelPrice(m)!, n, fast)));
  });
  test("Bun bug kept apart: a name of Object.prototype reads as a price", async () => {
    expect(typeof pricing.modelPrice("constructor")).toBe("function");
    expect(await driver.call("model_pricing.model_price", "constructor")).toEqual({ ok: null });
  });
});

// ── comment-author, created-by ──────────────────────────────────────────────
const AUTHORS = [
  "user", "system", "dispatcher", "verifier", "  System ", "USER", "agent", "agent:f2847a1c-9d31-4a6e-b0c7-51e2a8d4f903",
  "agent:9a3f01bc4d7e2f55", "agent:", "agent: tp1", "AGENT : x\ny", " Agent:\tA B ", "agentx:1", "guest:9260871e-780f", "guest:",
  "GUEST: x ", "Girare la barra viva della soglia di compattazione: due brac", "Aggiungi filtri sulla board Kanban",
  "Verifica attività aperte su Dancerooms", "i18n e unit test Fase 2", "Claude Code", "native-browser-pane-web", "claude", "agent-1", "Test",
  "a b c d", "x".repeat(25), "y".repeat(24), "ab cd ef", "ok\nno", "a   b   c   d", "  verifica  ", "", "   ", "\n", "é".repeat(24),
  "😀".repeat(12), "😀".repeat(13), "a\u00a0b\u00a0c\u00a0d", "a\u2028b", "a\u0085b", "\ufeffuser", "agent:abcdef😀", "İser", "ﬁ",
  ...noise(400, ["agent", "guest", ":", " ", "user", "a", "\n", "é", "\t", "A", "\u00a0", "system", "1234567"]),
];

describe("comment-author", () => {
  test("commentAuthorLabel and isAgentAuthor", async () => {
    await same("comment_author.comment_author_label", one([...AUTHORS, null]), (a) => author.commentAuthorLabel(a));
    await same("comment_author.is_agent_author", one([...AUTHORS, null]), author.isAgentAuthor);
  });
  test("known difference: a short id that cuts a surrogate pair", async () => {
    // Bun writes half of the pair (`\ud83d`), a Rust string cannot hold it: U+FFFD.
    const bun = author.commentAuthorLabel("agent:abcdefg😀").label;
    expect(bun.charCodeAt(bun.length - 1)).toBe(0xd83d);
    const rust = (await driver.call("comment_author.comment_author_label", "agent:abcdefg😀")) as { ok: { label: string } };
    expect(rust.ok.label).toBe("agent abcdefg\ufffd");
  });
  test("signatures", async () => {
    await same("comment_author.agent_author", one([...AUTHORS, null]), author.agentAuthor);
    await same("comment_author.canonical_agent_author", one([...AUTHORS, null]), author.canonicalAgentAuthor);
    await same("comment_author.recorded_actor", AUTHORS.flatMap((a) => [["human", a], ["agent", a]]).concat([["human", null]]),
      author.recordedActor);
    await same("comment_author.agent_author_sql", [[null], ["author"], ["c.author"]], author.agentAuthorSql);
  });
});

test("created-by", async () => {
  const values = ["human", "agent:jarvis", "cron:scheduled-card", "agent:a.b_c-1", " human ", "\u00a0cron:x\ufeff", "", "Human", "agent:",
    "agent: x", "robot:x", "agent:x y", "agent:;drop", "agent:" + "a".repeat(64), "agent:" + "a".repeat(65), "agent:é", "agent:a\n",
    "human\nx", "agent:-a", 3, true, {}, [], null, ...noise(200, ["agent", "cron", "human", ":", "a", " ", ".", "-", "_", "\n"])];
  await same("created_by.parse_created_by", one(values), createdBy.parseCreatedBy);
  await same("created_by.split_created_by", one(values.filter((v) => typeof v === "string" || v === null)), createdBy.splitCreatedBy);
});

// ── direct endpoints ────────────────────────────────────────────────────────
describe("direct-endpoints", () => {
  const labels = ["Qwen 3 :: 3090", "Località  Locale!", "***", "a".repeat(41), "a".repeat(39) + " b", "İstanbul", "ﬁx", "  --x--  ", "",
    "ß Æ ø", "ＡＢＣ", "Å Ω K", ...noise(200)];
  test("slug and names", async () => {
    await same("direct_endpoints.slugify_endpoint_label", one(labels), direct.slugifyEndpointLabel);
    await same("direct_endpoints.provider_name_for_endpoint", one(["qwen", ""]), (id) => direct.providerNameForEndpoint({ id: id ?? "" }));
    await same("direct_endpoints.is_direct_provider_name", one(["direct-qwen", "openai", "direct-", "Direct-x"]),
      direct.isDirectProviderName);
  });

  const URLS = [
    "http://127.0.0.1:18080/v1/", "http://10.0.0.2:8000", "https://Example.COM:443/A/b///", "http://example.com:80/v1?", "http://h/v1#",
    "http://h/v1?a=1", "http://h/#x", "http://user:pass@127.0.0.1:1", "http://user@h", "http://:@h/v1", "http://@h", "http://a:@h",
    "ftp://127.0.0.1", "file:///etc/passwd", "ws://h", "localhost:8080", "h.example", "http://", "http:///v1", "http:/h/v1",
    "http:h/v1", "HTTP://H/V1", "http://[::1]:8080/v1/", "http://[0:0:0:0:0:0:0:1]/", "http://0x7f.1/v1", "http://2130706433/",
    "http://bücher.example/ü", "http://h/a b", "http://h/%2e%2e/x", "http://h/a/../b/./c/", "http://h\\v1\\x", "http://h:65536",
    "http://h:abc", "http://h /v1", "http://exa mple/", "http://h/|^`{}", "http://h/\"<>", "https://h.:8443//v1//", "  http://h/v1  ",
    "http://h/v1\n", "ht\ttp://h/v1", "http://%68/v1", "http://h/'", "http://h/é?", "http://256.256.256.256/", "http://1.2.3.4.5/",
    "http://h:/v1", "data:text/plain,x", "//h/v1", "http://h/..", "http://xn--bcher-kva.example/", "http://a..b/", "http://_a.b/",
  ];

  test("validateDirectEndpoint", async () => {
    const base = { label: "a", baseUrl: "http://127.0.0.1:1" };
    const inputs: unknown[] = [
      "http://127.0.0.1", null, [], 3, {}, { baseUrl: "http://127.0.0.1:1" }, { label: "***", baseUrl: "http://127.0.0.1:1" },
      { label: "a" }, { label: "  ", baseUrl: "http://h" }, { label: "a", baseUrl: "  " }, { label: "a".repeat(60), baseUrl: "http://h" },
      { label: "a".repeat(61), baseUrl: "http://h" }, { label: "😀".repeat(31), baseUrl: "http://h" }, { label: 3, baseUrl: "http://h" },
      { ...base, id: " My Id " }, { ...base, id: "!!" }, { ...base, id: "  " }, { ...base, id: 4 },
      ...URLS.map((baseUrl) => ({ label: "a", baseUrl })),
      { ...base, auth: "bearer" }, { ...base, auth: "none" }, { ...base, auth: "basic" }, { ...base, auth: null },
      { ...base, modelFilter: "gpt" }, { ...base, modelFilter: null }, { ...base, modelFilter: [] },
      { ...base, modelFilter: [" gpt ", "b"] }, { ...base, modelFilter: ["gpt", " "] }, { ...base, modelFilter: ["gpt", 1] },
      ...[10, 999, 1000, 1500.5, 600000, 600001, "1000", null, true, 1e300].map((timeoutMs) => ({ ...base, timeoutMs })),
      ...[{ "qwen-200k": 200192 }, { m: 0 }, { m: -1 }, { m: 1.5 }, { m: "1" }, { " ": 1 }, {}, null, [], "x", { b: 2, "10": 1, a: 3 },
        { m: 1e21 }, JSON.parse('{"__proto__": 5}'), JSON.parse('{"__proto__": 0}'), JSON.parse('{"__proto__": 5, "m": 1}')]
        .map((contextWindows) => ({ ...base, contextWindows })),
      ...[false, true, "yes", null, 0].map((includeUsage) => ({ ...base, includeUsage })),
    ];
    await same("direct_endpoints.validate_direct_endpoint", one(inputs), written(direct.validateDirectEndpoint));
  });
});

// ── fallback engines, free models ───────────────────────────────────────────
test("isFallbackEngine", async () => {
  await same("fallback_engines.is_fallback_engine", one([...FALLBACK_ENGINES, "Claude", "", 1, null, {}]), isFallbackEngine);
});

describe("free-models", () => {
  const values = ["jcode:free-auto", "free-auto", "free:auto", " free:auto ", "claude-opus-5", "jcode:claude", "jcode:free-x",
    "free-auto:nim-nemotron-ultra", "codex:free-auto", "free", "jcode:", "", "  ", "\u00a0free-1\n", null];
  const TEXTS = [
    "Tradurre Zeno in 11 lingue", "Sweep: trova tutti i call site di getProvider", "Aggiornare la documentazione del README",
    "Scrivere i test per il parser delle date", "Refactor del modulo board con i test già verdi", "Rivedere la sicurezza dei token OAuth",
    "Fare il merge della PR 2101", "Migrazione dei dati utenti al nuovo schema", "Tradurre le buste paga dei clienti veri",
    "Ridisegnare la pagina prezzi", "Tradurre il README", "refactor con i test", "REFACTOR\ntutto\nTEST GIÀ VERDI", "refactor green test",
    "estrai in un file, test verdi", "vulnerabilità nota", "vulnerabilitàx", "password1", "lapassword", "è password", "passwordè",
    "SECURITY", "securıty", "ſecurity", "docsè", "édocs", "cliente vero", "tradúci", "unirà", "localisé", "tradu", "i18n", "aggiungi test",
    "unità", "", "dati personali", "tokenaccesso", "permesso di accesso", "atterraggio", "testi i test", "write test",
    ...noise(500, ["merge", "docs", "test", "security", "refactor", " ", "già", "verdi", "è", "é", "-", "_", "tradu", "auth", "a", "\n",
      "green ", "tests", "lint", "dati ", "personali", "1"]),
  ];
  const boards = [{ id: "topics-app-heb33m" }, { id: "jarvis-private" }, { id: "x", incognito: true }, { id: "x", incognito: false },
    { id: "a", slug: "my-Private" }, { id: "a", path: "/h/PRIVATO/x" }, { id: "privately" }, { id: "private_1" }, { id: "a", slug: null }];

  test("model names", async () => {
    await same("free_models.is_free_model_id", one(values), free.isFreeModelId);
    await same("free_models.is_free_task_model", one(values), free.isFreeTaskModel);
    await same("free_models.is_free_auto_selection", one(values), free.isFreeAutoSelection);
    await same("free_models.is_private_board",
      one([...boards, ...noise(200, ["private", "-", "_", "/", "x", "privata", "jarvis", "é"]).map((id) => ({ id }))]), free.isPrivateBoard);
  });

  test("freeRouteVerdict", async () => {
    const board = { id: "topics-app-heb33m" };
    await same("free_models.free_route_verdict", [
      ...TEXTS.map((text) => [{ board, text }]),
      ...TEXTS.slice(0, 60).map((text) => [{ board, text: "Tradurre", description: text }]),
      ...boards.map((b) => [{ board: b, text: "Tradurre il README" }]),
      ...[0, 1, 1.5, 2, 3, 2.5, 1e21].map((gateRejections) => [{ board, text: "Tradurre il README", gateRejections }]),
    ], free.freeRouteVerdict);
  });

  test("the gate", async () => {
    const verifiers = [null, { approve: true, reason: "" }, { approve: false, reason: " manca ja \n" }, { approve: false, reason: "  " },
      { approve: false }];
    await same("free_models.free_gate_outcome",
      [false, true].flatMap((checksOk) => verifiers.flatMap((verifier) =>
        [0, 1, 2, 0.5].map((priorRejections) => [{ checksOk, verifier, priorRejections }]))),
      free.freeGateOutcome);
    await same("free_models.count_free_gate_rejections",
      one([[], [{ content: free.FREE_GATE_REJECT_MARK + " x" }, { content: "x" }, { content: null }, {},
        { content: free.FREE_GATE_REJECT_MARK }]]), free.countFreeGateRejections);
  });

  test("freeUsageRows", async () => {
    const channel = (id: string, tokens: number, cap = false) => ({ id, requests: tokens ? 1 : 0, tokens, estimated: 0,
      cap: cap ? { unit: "tokens", limit: 10, period: "day" } : null, remaining: cap ? 10 - tokens : null, benched: null });
    const ids = ["a", "B", "b", "a-b", "a_b", "a.b", "a:b", "ab", "a1", "a10", "a2", "A", "nim-x", "nim_x", "é", "e", "f", "a/b", "a b"];
    await same("free_models.free_usage_rows", one([
      null,
      { day: "d", total_tokens: 7, channels: [channel("a", 2), channel("b", 0), channel("c", 5, true), channel("d", 0, true)] },
      { day: "d", total_tokens: 0, channels: ids.map((id) => channel(id, 3)) },
    ]), free.freeUsageRows);
  });
});

// ── model maker, merge key, provider labels ─────────────────────────────────
describe("model maker and merge key", () => {
  const jcode = readFileSync(join(ROOT, "tests/e2e/fixtures/jcode-models.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const ids = [...jcode, ...MODELS, "gpt-oss:20b", "codex:gpt-6-sol", "qwen3-coder:30b", "anthropic/claude-sonnet-4.5", "x-ai/grok-4",
    "nvidia/llama-3.1-nemotron-70b-instruct", "google/gemma-3-4b-it", "zai-glm-4.7", "muse:muse-spark-1.3", "relay-house",
    "databricks/dbrx-instruct", "/leading", "nvidia", "nvidiax", "ﬁrm/x", "éclair/x", "😀co/x", "llama3.3:latest", "a:latest[1m]",
    "o4-mini", "claude-sonnet-4-20250514", "claude-opus-5-20261221[1m]", "a-20251001-b", "a-202510011", "a-20251001-20251002",
    "x-1-2-3", "x-[a]-1[b]", "x]", "[x]", "a-1-b[2]]", "5", "5-5", "", ...MODEL_NOISE,
    ...noise(300, ["a", "-", "1", "2", "20251001", "[", "]", ":", ".", "/", "latest", "topics", " "])];

  test("bareModelId, mergeKey, familyVersion", async () => {
    await same("model_maker.bare_model_id", one(ids), (id) => maker.bareModelId(id ?? ""));
    await same("model_merge_key.merge_key", one(ids), (id) => merge.mergeKey(id ?? ""));
    await same("model_merge_key.family_version", one([...ids, ...ids.map((id) => merge.mergeKey(id))]),
      written((k) => merge.familyVersion(k ?? "")));
  });

  test("compareVersions", async () => {
    const versions = [[], [5], [5, 0], [5, 1], [4, 8], [2, 5], [4]];
    await same("model_merge_key.compare_versions", versions.flatMap((a) => versions.map((b) => [a, b])), merge.compareVersions);
  });

  test("modelMaker, engineMaker, makerLabel, providerLabel", async () => {
    await same("model_maker.model_maker", ids.flatMap((id) => [[id, "jcode", "jcode"], [id, "relay", null]]),
      (id, name, label) => maker.modelMaker(id ?? "", { name, label }));
    const names = ["claude-code", "claude", "codex", "openai", "gemini", "muse", "topics", "jcode", "direct-x", "goose", "", "Ärger", "ßa",
      "😀x", "vendor:acme", "vendor:", "anthropic", "meta", "xai"];
    await same("model_maker.engine_maker", one(names), (n) => maker.engineMaker(n ?? ""));
    await same("model_maker.maker_label", one(names), (n) => maker.makerLabel(n ?? ""));
    await same("provider_labels.provider_label", one(names), (n) => providerLabel(n ?? ""));
  });
});

test("an owner name keeps a board off the free models", async () => {
  const driver = startDriver();
  const board = { id: "notes-ada-x1" };
  expect(await driver.call("free_models.is_private_board", board)).toEqual({ ok: false });
  expect(await driver.call("free_models.is_private_board", board, ["Ada"])).toEqual({ ok: true });
  driver.stop();
});
