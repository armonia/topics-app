/**
 * «Automatic» in the native engine picks a model (MSEL-15).
 *
 * A chat on Automatic starts on the newest everyday model. When the turn before
 * showed the work had grown (a sub-agent, many tool calls, a large context), the
 * next turn starts on the newest most capable one and the chat stays there:
 * every change of model throws the prompt cache away. A model chosen by hand,
 * on the chat or in Settings, is never touched. Families only: which release
 * serves them is the catalog's business.
 *
 * The Rust twin is `native/server-db/src/auto_model.rs`.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import { agentEngineSettingsPath } from "./agent-engine-settings";

export const EVERYDAY_FAMILY = "sonnet";
export const CAPABLE_FAMILY = "opus";

export interface AutoModelThresholds {
  /** Sub-agents launched by the turn before: at least this many. */
  subAgents: number;
  /** Tool calls of the turn before: at least this many. */
  toolCalls: number;
  /** Prompt tokens of the last model call: more than this many. */
  contextTokens: number;
}

export const AUTO_MODEL_DEFAULTS: AutoModelThresholds = { subAgents: 1, toolCalls: 15, contextTokens: 60_000 };

export interface TurnFacts {
  subAgents: number;
  toolCalls: number;
  contextTokens: number;
}

/** The `autoModel` key of `agent-engine.json`; a missing or broken value keeps the default. */
export function parseAutoModelThresholds(raw: unknown): AutoModelThresholds {
  const src = (raw as { autoModel?: Record<string, unknown> } | null)?.autoModel;
  const read = (key: keyof AutoModelThresholds) => {
    const value = src?.[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : AUTO_MODEL_DEFAULTS[key];
  };
  return { subAgents: read("subAgents"), toolCalls: read("toolCalls"), contextTokens: read("contextTokens") };
}

export function readAutoModelThresholds(path: string = agentEngineSettingsPath()): AutoModelThresholds {
  try {
    if (existsSync(path)) return parseAutoModelThresholds(JSON.parse(readFileSync(path, "utf-8")));
  } catch { /* a broken file is the default */ }
  return { ...AUTO_MODEL_DEFAULTS };
}

export function outgrows(facts: TurnFacts, limits: AutoModelThresholds): boolean {
  return facts.subAgents >= limits.subAgents || facts.toolCalls >= limits.toolCalls || facts.contextTokens > limits.contextTokens;
}

function toolNames(row: { blocks: unknown; tool_calls: unknown }): string[] {
  const list = (column: unknown): Array<{ kind?: unknown; name?: unknown; toolCall?: { name?: unknown } } | null> => {
    try {
      const parsed = JSON.parse(decodeCol(column) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  // A row with a timeline keeps its tool calls only there.
  const inBlocks = list(row.blocks).filter((b) => b?.kind === "tool").map((b) => String(b?.toolCall?.name ?? ""));
  return inBlocks.length > 0 ? inBlocks : list(row.tool_calls).map((t) => String(t?.name ?? ""));
}

/** The answer rows of the turn before: those after the last message written before the last answer. */
const PREVIOUS_TURN = `
  SELECT blocks, tool_calls FROM messages
   WHERE session_key = ?1 AND role = 'assistant' AND COALESCE(partial, 0) = 0
     AND sort_order > COALESCE((
       SELECT MAX(sort_order) FROM messages
        WHERE session_key = ?1 AND role = 'user' AND sort_order < (
          SELECT MAX(sort_order) FROM messages WHERE session_key = ?1 AND role = 'assistant' AND COALESCE(partial, 0) = 0)
     ), -1)`;

export function previousTurnFacts(db: Database, sessionKey: string): TurnFacts {
  const rows = db.query(PREVIOUS_TURN).all(sessionKey) as Array<{ blocks: unknown; tool_calls: unknown }>;
  const names = rows.flatMap(toolNames);
  return {
    subAgents: names.filter((name) => /(^|__)spawn_agent$/.test(name)).length,
    toolCalls: names.length,
    contextTokens: (db.query("SELECT last_prompt_tokens AS n FROM topics WHERE session_key = ?").get(sessionKey) as { n: number | null } | null)?.n ?? 0,
  };
}

/**
 * The model a turn of an Automatic chat starts on. `climbed` = this call moved
 * the chat up, and the caller announces the topic. `mayClimb` is false for a
 * turn that does not start here (a reattach, a woken turn).
 */
export function automaticModel(
  db: Database,
  chat: { topicId: string; sessionKey: string },
  options: { mayClimb: boolean; newest: (family: "sonnet" | "opus") => string; thresholds?: AutoModelThresholds },
): { model: string; climbed: boolean } {
  const kept = (db.query("SELECT auto_model FROM topics WHERE id = ?").get(chat.topicId) as { auto_model: string | null } | null)?.auto_model;
  if (kept) return { model: kept, climbed: false };
  if (options.mayClimb && outgrows(previousTurnFacts(db, chat.sessionKey), options.thresholds ?? readAutoModelThresholds())) {
    const model = options.newest(CAPABLE_FAMILY);
    db.query("UPDATE topics SET auto_model = ? WHERE id = ?").run(model, chat.topicId);
    return { model, climbed: true };
  }
  return { model: options.newest(EVERYDAY_FAMILY), climbed: false };
}

/** A default chosen by hand replaces what Automatic had decided for the chat. */
export function forgetAutomaticModel(db: Database, topicId: string): void {
  db.query("UPDATE topics SET auto_model = NULL WHERE id = ?").run(topicId);
}

/** The prompt size of the latest model call of a chat served by the Topics engine. */
export function recordPromptSize(db: Database, topicId: string, tokens: number): void {
  if (tokens > 0) db.query("UPDATE topics SET last_prompt_tokens = ? WHERE id = ?").run(Math.round(tokens), topicId);
}
