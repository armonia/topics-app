/**
 * CONTEXT CEILING FOR CARD AGENTS.
 *
 * Every model call re-reads the whole context, so a session that crosses a few
 * hundred thousand tokens pays that size again on EVERY call of EVERY next
 * turn (measured: 193 turns above 20M tokens read each, 37% of the weekly
 * quota). Before the turn after the ceiling is crossed, the session is
 * compacted; when it cannot be, the turn carries a one-line instruction to
 * hand long reads to a sub-agent.
 *
 * Only board card sessions are touched: a person's own chat is never
 * compacted behind their back.
 */

import type { Database } from "bun:sqlite";
import { insertCompactionMarkerIfNew } from "../db/compaction-markers";
import { getSessionContext } from "../db/session-context";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { CompactNowResult } from "../providers/native/provider";

export const DEFAULT_CONTEXT_CEILING_TOKENS = 300_000;
/** How long a CLI `/compact` turn may take before we give up and nudge instead. */
export const CLI_COMPACT_TIMEOUT_MS = 180_000;

/** `TOPICS_CONTEXT_CEILING_TOKENS`: tokens, `0` switches the guard off. */
export function contextCeilingTokens(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TOPICS_CONTEXT_CEILING_TOKENS;
  if (raw == null || raw.trim() === "") return DEFAULT_CONTEXT_CEILING_TOKENS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_CONTEXT_CEILING_TOKENS;
}

/** True when the topic is the assigned workspace of a live board card. */
export function isCardTopic(db: Database, topicId: string | null | undefined): boolean {
  if (!topicId) return false;
  try {
    const row = db.prepare(
      `SELECT 1 AS hit FROM tasks WHERE assigned_topic_id = ? AND archived = 0 AND status IN ('todo','in_progress','review') LIMIT 1`,
    ).get(topicId);
    return !!row;
  } catch {
    return false;
  }
}

export type CeilingOutcome =
  | { action: "none" }
  | { action: "compacted"; before: number; after?: number }
  | { action: "nudge"; used: number };

type ProviderWithCompaction = AIProvider & { compactNow?: (key: string) => CompactNowResult };

/** The line a turn carries when the context is over the ceiling and could not be compacted. */
export function delegationNudge(usedTokens: number): string {
  const k = Math.round(usedTokens / 1000);
  return `<context-ceiling>This session's context is ${k}k tokens and every call re-reads all of it. Hand long reads (large files, logs, searches, test output) to a sub-agent and keep only its conclusion here.</context-ceiling>`;
}

/** Runs a bare `/compact` turn on a CLI session and resolves when it ends. */
function compactViaCli(provider: AIProvider, sessionKey: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const handler: StreamHandler = {
      onTextDelta: () => {},
      onToolStart: () => {},
      onToolResult: () => {},
      onDone: () => finish(true),
      onError: () => finish(false),
    };
    provider.sendChat(sessionKey, "/compact", handler).catch(() => finish(false));
  });
}

/**
 * Decide and act BEFORE a card turn. Never throws: a failed compaction
 * degrades to the nudge, and the turn goes on.
 */
export async function enforceContextCeiling(input: {
  db: Database;
  sessionKey: string;
  topicId: string | null | undefined;
  provider: AIProvider;
  ceiling?: number;
  cliTimeoutMs?: number;
}): Promise<CeilingOutcome> {
  const ceiling = input.ceiling ?? contextCeilingTokens();
  if (ceiling <= 0 || !isCardTopic(input.db, input.topicId)) return { action: "none" };
  const used = getSessionContext(input.db, input.sessionKey)?.usedTokens ?? 0;
  if (used <= ceiling) return { action: "none" };

  const engine = input.provider as ProviderWithCompaction;
  let before = used;
  let after: number | undefined;
  let compacted = false;
  try {
    if (typeof engine.compactNow === "function") {
      const r = engine.compactNow(input.sessionKey);
      if (r.compacted) { compacted = true; before = r.before; after = r.after; }
    } else if (input.provider.name === "claude-code") {
      const ok = await compactViaCli(input.provider, input.sessionKey, input.cliTimeoutMs ?? CLI_COMPACT_TIMEOUT_MS);
      // The size after a CLI compaction is measured by the first call of the
      // next turn, which backfills the marker.
      compacted = ok;
    }
  } catch {
    compacted = false;
  }
  if (!compacted) return { action: "nudge", used };
  try {
    insertCompactionMarkerIfNew(input.db, {
      sessionKey: input.sessionKey,
      topicId: input.topicId ?? null,
      afterMessageId: null,
      marker: { trigger: "auto", preTokens: before, ...(after != null ? { postTokens: after } : {}) },
    });
  } catch { /* the divider is cosmetic */ }
  return { action: "compacted", before, after };
}
