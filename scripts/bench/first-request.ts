#!/usr/bin/env bun
/**
 * THE FIRST REQUEST: how many tokens the native runtime sends before the
 * conversation has said anything.
 *
 *   bun run scripts/bench/first-request.ts                    this repo as the project
 *   bun run scripts/bench/first-request.ts --project DIR      another project folder
 *   bun run scripts/bench/first-request.ts --out FILE         another artefact path
 *
 * In process, no server. It counts through the API (`ANTHROPIC_API_KEY`, or the
 * OAuth login the native runtime already holds) and falls back to an estimate. The body
 * is built by the same functions the native provider calls on a new chat:
 * `nativeSystemPrompt` for the system prompt, CODING_TOOLS plus the Topics
 * tools through `withDeferredMcp` for the tool list, `assembleTopicContext` +
 * `adaptEnvelope` for the context that rides in the first user message, and
 * `buildRoundRequest` for the body itself.
 *
 * Counted ("measured") by POST /v1/messages/count_tokens: totals by difference,
 * each context block on its own. With no credential the numbers are characters
 * / 3.5 ("estimated") and the artefact says so in `method`.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { adaptEnvelope } from "../../server/context/adapt";
import { assembleTopicContext } from "../../server/context/assemble";
import { buildRoundRequest } from "../../server/providers/native/agent-loop";
import { getAccessToken } from "../../server/providers/native/auth";
import { claudeCliUserAgent } from "../../server/providers/native/cli-user-agent";
import { nativeSystemPrompt } from "../../server/providers/native/provider";
import { withDeferredMcp } from "../../server/providers/native/tool-deferral";
import { CODING_TOOLS } from "../../server/providers/native/tools";
import { topicsToolSpecs } from "../../server/providers/native/topics-tools";
import type { AppContext, Topic } from "../../server/types";

const REPO_ROOT = resolve(join(import.meta.dir, "..", ".."));
const CHARS_PER_TOKEN = 3.5;
/** The user's opening line: short on purpose, so the number is the overhead. */
const FIRST_MESSAGE = "hi";

/** First-request medians recorded on 2026-12-21 from session logs, same method as the internal report. */
export const REFERENCES = {
  claude_code_empty_folder: 44_800,
  jcode_user_config: 34_600,
  jcode_clean: 12_800,
  codex_median_38_sessions: 34_100,
  topics_native_before: 60_600,
} as const;

export const SCHEMA = "topics.bench.first-request/1";

/* ------------------------------------------------------------- pure part */

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

interface BodyLike {
  system?: unknown;
  tools?: unknown;
  messages?: unknown;
}

/** A tool marked `defer_loading` is not in the prompt until searched: it costs nothing here. */
function loadedTools(tools: unknown): unknown[] {
  if (!Array.isArray(tools)) return [];
  return tools.filter((t) => !(typeof t === "object" && t !== null && (t as { defer_loading?: boolean }).defer_loading));
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (typeof value === "object" && value !== null) {
    const v = value as { text?: unknown; content?: unknown };
    if (typeof v.text === "string") return v.text;
    if (v.content !== undefined) return textOf(v.content);
  }
  return "";
}

/** The three parts of a request body, each estimated at chars / 3.5. */
export function estimateBody(body: BodyLike): { total: number; tools: number; system: number; context: number } {
  const tools = estimateTokens(loadedTools(body.tools).map((t) => JSON.stringify(t)).join(""));
  const system = estimateTokens(textOf(body.system));
  const context = estimateTokens(textOf(body.messages));
  return { total: tools + system + context, tools, system, context };
}

export interface FirstRequestArtefact {
  schema: string;
  measured_at: string;
  machine: string;
  method: "measured" | "estimated";
  method_note: string;
  project: string;
  native: {
    total: number;
    tools: number;
    system: number;
    context: number;
    tools_loaded: number;
    tools_deferred: number;
    perBlock: Array<{ id: string; tokens: number }>;
  };
  /** The same request with no user instruction files, memory or skills: what Topics itself adds. */
  native_clean?: { total: number; tools: number; system: number; context: number };
  references: typeof REFERENCES & { source: string };
}

export function buildArtefact(args: {
  measuredAt: string;
  machine: string;
  method: "measured" | "estimated";
  project: string;
  parts: { total: number; tools: number; system: number; context: number };
  toolsLoaded: number;
  toolsDeferred: number;
  blocks: Array<{ id: string; content: string; tokens?: number }>;
  cleanParts?: { total: number; tools: number; system: number; context: number };
}): FirstRequestArtefact {
  return {
    schema: SCHEMA,
    measured_at: args.measuredAt,
    machine: args.machine,
    method: args.method,
    method_note:
      args.method === "measured"
        ? "every number counted by POST /v1/messages/count_tokens (totals by difference, each context block on its own)"
        : "chars / 3.5 over the text and the JSON of the loaded tools; no API key, so nothing was counted by the API",
    project: args.project,
    native: {
      ...args.parts,
      tools_loaded: args.toolsLoaded,
      tools_deferred: args.toolsDeferred,
      perBlock: args.blocks
        .map((b) => ({ id: b.id, tokens: b.tokens ?? estimateTokens(b.content) }))
        .sort((a, b) => b.tokens - a.tokens),
    },
    ...(args.cleanParts ? { native_clean: args.cleanParts } : {}),
    references: {
      ...REFERENCES,
      source: "median first request, recorded 2026-12-21 from session logs with the internal report's method",
    },
  };
}

/* ------------------------------------------------------------- the body */

/** An empty DB with the goals table, so a new chat reads "no goal" instead of logging a missing table. */
function goalsDb(): Database {
  const db = new Database(":memory:");
  db.exec(readFileSync(join(REPO_ROOT, "runtime/db/migrations/064-topic-goals.sql"), "utf8"));
  return db;
}

function contextFor(projectDir: string, scratch: string) {
  const topic = { id: "bench", name: "Chat", sessionKey: "topic:bench", projectPath: projectDir } as unknown as Topic;
  const ctx = {
    BASE_DIR: scratch,
    STATE_DIR: scratch,
    APP_DATA_DIR: join(scratch, "app-data"),
    getTopicBySessionKey: (sk: string) => (sk === topic.sessionKey ? topic : null),
    loadLocalMessages: () => [],
    loadTopics: () => ({ topics: { [topic.id]: topic } }),
    resolveTopicCwd: () => projectDir,
    db: goalsDb(),
  } as unknown as AppContext;
  return assembleTopicContext(ctx, {
    sessionKey: topic.sessionKey,
    providerName: "topics",
    providerStrategy: "inline-system",
    userMessageOverride: { content: FIRST_MESSAGE },
  });
}

function firstRequest(projectDir: string, scratch: string) {
  const envelope = contextFor(projectDir, scratch);
  const payload = adaptEnvelope(envelope);
  const offered = withDeferredMcp([...CODING_TOOLS, ...topicsToolSpecs(undefined, { hasProject: true })], []);
  const { body } = buildRoundRequest({
    model: "claude-opus-5",
    system: nativeSystemPrompt({ workspace: true, globalOrchestrator: false, delegate: true }),
    history: [{ role: "user", content: payload.userContent }],
    tools: () => offered as never,
  });
  // Block ids can carry absolute paths: the home folder becomes "~" so the artefact names no user.
  const home = homedir();
  const blocks = envelope.systemBlocks
    .filter((b) => b.enabled)
    .map((b) => ({ id: b.id.split(home).join("~"), content: b.content }));
  const deferred = offered.filter((t) => (t as { defer_loading?: boolean }).defer_loading).length;
  return { body, blocks, toolsLoaded: offered.length - deferred, toolsDeferred: deferred };
}

/** Headers that authenticate a count: an API key when set, else the same OAuth token the native runtime uses. */
async function countAuth(): Promise<Record<string, string> | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (key) return { "x-api-key": key };
  try {
    const token = await getAccessToken();
    if (!token) return null;
    return { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": claudeCliUserAgent() };
  } catch {
    return null;
  }
}

async function countTokens(auth: Record<string, string>, body: Record<string, unknown>): Promise<number> {
  const { stream: _s, max_tokens: _m, thinking: _t, output_config: _o, ...rest } = body;
  const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
    method: "POST",
    headers: { ...auth, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(rest),
  });
  if (!res.ok) throw new Error(`count_tokens ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { input_tokens: number }).input_tokens;
}

/** Totals by difference: the whole body, then without tools, then the messages alone. */
async function measuredParts(auth: Record<string, string>, body: Record<string, unknown>) {
  const { tools: _t, ...noTools } = body;
  const { system: _s, ...messagesOnly } = noTools;
  const total = await countTokens(auth, body);
  const withoutTools = await countTokens(auth, noTools);
  const context = await countTokens(auth, messagesOnly);
  return { total, tools: total - withoutTools, system: withoutTools - context, context };
}

/** Each context block counted alone, minus the cost of an empty message. */
async function measuredBlocks(auth: Record<string, string>, blocks: Array<{ id: string; content: string }>) {
  const one = (text: string) => countTokens(auth, { model: "claude-opus-5", messages: [{ role: "user", content: text }] });
  const floor = await one(".");
  return Promise.all(blocks.map(async (b) => ({ ...b, tokens: Math.max(0, (await one(b.content)) - floor) })));
}

/* ------------------------------------------------------------------ CLI */

function option(argv: string[], name: string): string | null {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && at + 1 < argv.length ? (argv[at + 1] ?? null) : null;
}

function machine(): string {
  const list = cpus();
  return `${list[0]?.model ?? "unknown CPU"}, ${list.length} cores, ${Math.round(totalmem() / 1024 ** 3)} GB, ${process.platform} ${process.arch}`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const project = resolve(option(argv, "project") ?? REPO_ROOT);
  const out = resolve(option(argv, "out") ?? join(REPO_ROOT, "bench/results/first-request.json"));
  const scratch = join(process.env.TMPDIR ?? "/tmp", `first-request-${process.pid}`);
  mkdirSync(scratch, { recursive: true });

  const built = firstRequest(project, scratch);
  if (argv.includes("--dump-body")) {
    console.log(JSON.stringify(built));
    return;
  }
  const auth = await countAuth();
  const method = auth ? "measured" : "estimated";
  const parts = auth ? await measuredParts(auth, built.body) : estimateBody(built.body);
  const blocks = auth ? await measuredBlocks(auth, built.blocks) : built.blocks;
  // The same chat on an empty home: no global rules, no memory index, no skills. What is left is Topics' own weight.
  // A child process, because `os.homedir()` does not follow a HOME changed at run time.
  const emptyHome = join(scratch, "empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const child = Bun.spawnSync([process.execPath, import.meta.path, "--dump-body", "--project", project], {
    env: { ...process.env, HOME: emptyHome },
  });
  if (child.exitCode !== 0) throw new Error(`clean build failed: ${child.stderr.toString()}`);
  const cleanBuilt = JSON.parse(child.stdout.toString()) as ReturnType<typeof firstRequest>;
  const cleanParts = auth ? await measuredParts(auth, cleanBuilt.body) : estimateBody(cleanBuilt.body);

  const artefact = buildArtefact({
    measuredAt: new Date().toISOString(),
    machine: machine(),
    method,
    project: basename(project),
    parts,
    toolsLoaded: built.toolsLoaded,
    toolsDeferred: built.toolsDeferred,
    blocks,
    cleanParts,
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(artefact, null, 2)}\n`);

  const k = (n: number) => `${(n / 1000).toFixed(1)}k`.padStart(7);
  console.log(`First request, Topics native (${method}), project ${project}`);
  console.log(`  total    ${k(parts.total)}`);
  console.log(`  tools    ${k(parts.tools)}   ${built.toolsLoaded} loaded, ${built.toolsDeferred} deferred`);
  console.log(`  system   ${k(parts.system)}`);
  console.log(`  context  ${k(parts.context)}`);
  console.log(`  no user config: ${k(cleanParts.total)} (tools ${k(cleanParts.tools)}, context ${k(cleanParts.context)})`);
  console.log(`\nContext blocks (${auth ? "counted by the API" : "chars / 3.5"}):`);
  for (const b of artefact.native.perBlock) console.log(`  ${k(b.tokens)}  ${b.id}`);
  console.log("\nReferences (recorded 2026-12-21, not re-run):");
  for (const [name, value] of Object.entries(REFERENCES)) console.log(`  ${k(value)}  ${name}`);
  console.log(`\nWritten: ${out}`);
}

if (import.meta.main) {
  await main();
}
