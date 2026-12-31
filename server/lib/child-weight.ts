/**
 * What a sub-agent weighs: the number the rows of the live-work strip carry
 * next to their name.
 *
 * Nothing here is invented. The weight is the provider's own report: a native
 * child's registry and last measured context, a CLI child's transcript (the
 * tokens of its last call are its context). With no report the fields are
 * absent and the UI draws nothing. How long its kind takes is written when it
 * is born (`insertSubagent`).
 */
import type { Database } from "bun:sqlite";
import type { WorkWeight } from "../../shared/live-work";
import { getSessionContext } from "../db/session-context";
import { readNativeUsage } from "../providers/native-usage-registry";
import { classifyContext, contextWindowFor, windowForMeasure } from "../../scripts/lib/usage/context-window";
import { createTranscriptUsageReader, type SessionUsage } from "../../scripts/lib/usage/transcript-usage";
import { findClaudeTranscript } from "../../scripts/lib/usage/claude-transcript-path";
import type { SubagentRow } from "./subagent-store";

const transcripts = createTranscriptUsageReader();

const centsOf = (u: SessionUsage): number => (typeof u.costUsd === "number" ? Math.round(u.costUsd * 100) : 0);

/** The weight of a session out of its usage totals and, when there is one, its context measure. */
export function weightOf(u: SessionUsage, context: { used: number; size: number; estimated: boolean } | null): WorkWeight | null {
  if (u.billableTokens <= 0 && u.cacheReadTokens <= 0 && !context) return null;
  return {
    usedTokens: context ? context.used : null,
    windowTokens: context ? context.size : null,
    estimated: context?.estimated ?? false,
    billableTokens: u.billableTokens,
    cacheReadTokens: u.cacheReadTokens,
    costCents: centsOf(u),
  };
}

/** A native child: its engine's usage registry and the context measure persisted for its chat. */
export function nativeChildWeight(db: Database, row: Pick<SubagentRow, "sessionKey" | "model">): WorkWeight | null {
  if (!row.sessionKey) return null;
  const usage = readNativeUsage(row.sessionKey);
  const measured = getSessionContext(db, row.sessionKey);
  const context = measured ? classifyContext(measured.usedTokens, windowForMeasure(measured, row.model)) : null;
  if (!usage && !context) return null;
  return weightOf(usage ?? emptyUsage(), context);
}

/** A CLI child: its transcript. The tokens of its last call are the context it carries now. */
export function cliChildWeight(row: Pick<SubagentRow, "cwd" | "claudeSessionId">): WorkWeight | null {
  if (!row.claudeSessionId) return null;
  const path = findClaudeTranscript(row.cwd, row.claudeSessionId);
  if (!path) return null;
  const usage = transcripts.read(path);
  const last = usage.lastCall;
  const context = last ? classifyContext(last.contextTokens, contextWindowFor(last.model)) : null;
  return weightOf(usage, context);
}

function emptyUsage(): SessionUsage {
  return { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, billableTokens: 0 };
}
