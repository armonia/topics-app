/**
 * What the free channels spent today, per channel and per UTC day, in the DB.
 *
 * Every answer the router forwards almost always carries `usage`: it is summed
 * into `free_router_usage`. When it does not, the tokens are sized from the
 * characters (4 per token) and kept apart as `estimated_tokens`, so the report
 * says how much of the total is a guess. The day is UTC because that is when
 * the providers reset their free quotas.
 */
import type { Database } from "bun:sqlite";
import { getDatabase } from "../../../scripts/lib/db/db";
import type { FreeUsageChannel, FreeUsageReport } from "../../../shared/free-models";
import { FREE_CHANNELS, type FreeChannel } from "./channels";

/** Days kept in the table: two weeks is enough for "how did last week go". */
export const USAGE_DAYS_KEPT = 14;

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

/** UTC day of a timestamp, `YYYY-MM-DD`. */
export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The last non-null `usage` of a JSON answer or of an SSE stream, or null. */
export function extractUsage(data: string | Uint8Array): TokenUsage | null {
  const text = typeof data === "string" ? data : new TextDecoder().decode(data);
  const pieces = [text, ...text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim())];
  let found: TokenUsage | null = null;
  for (const piece of pieces) {
    let parsed: unknown;
    try { parsed = JSON.parse(piece); } catch { continue; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const usage = (parsed as { usage?: unknown }).usage;
    if (!usage || typeof usage !== "object") continue;
    const u = usage as Record<string, unknown>;
    if (!("prompt_tokens" in u) && !("completion_tokens" in u)) continue;
    found = { prompt_tokens: Number(u.prompt_tokens) || 0, completion_tokens: Number(u.completion_tokens) || 0 };
  }
  return found;
}

/** Cloudflare Workers AI neurons for one request to gpt-oss-120b: ~31.8K per M
 *  input tokens, ~68.2K per M output tokens, 4 characters ~ 1 token. */
export function neuronsEstimate(body: Record<string, unknown>): number {
  const tokensIn = JSON.stringify(body.messages ?? []).length / 4 + JSON.stringify(body.tools ?? []).length / 4;
  const asked = Number(body.max_tokens ?? body.max_completion_tokens) || 2000;
  return tokensIn * 0.0318 + Math.min(asked, 4000) * 0.0682;
}

interface UsageRow {
  channel: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  estimated_tokens: number;
}

export interface FreeUsageStore {
  /** Sum one answer. `usage` null = `estimate` is counted as estimated tokens. */
  record(channel: string, usage: TokenUsage | null, estimate: number, day?: string): void;
  /** True when the channel still has free budget today, and takes the request's share of it. */
  budgetTake(channel: FreeChannel, body: Record<string, unknown>, day?: string): boolean;
  rows(day: string): Map<string, UsageRow>;
}

/** The store over the server DB; tests hand in their own database. */
export function createFreeUsageStore(db: () => Database = getDatabase): FreeUsageStore {
  const upsert = (day: string, channel: string, cols: { requests?: number; prompt?: number; completion?: number; estimated?: number; neurons?: number }) => {
    db().query(
      `INSERT INTO free_router_usage (day, channel, requests, prompt_tokens, completion_tokens, estimated_tokens, neurons)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(day, channel) DO UPDATE SET
         requests = requests + excluded.requests,
         prompt_tokens = prompt_tokens + excluded.prompt_tokens,
         completion_tokens = completion_tokens + excluded.completion_tokens,
         estimated_tokens = estimated_tokens + excluded.estimated_tokens,
         neurons = neurons + excluded.neurons`,
    ).run(day, channel, cols.requests ?? 0, cols.prompt ?? 0, cols.completion ?? 0, cols.estimated ?? 0, cols.neurons ?? 0);
  };

  return {
    record(channel, usage, estimate, day = utcDay()) {
      upsert(day, channel, usage
        ? { requests: 1, prompt: usage.prompt_tokens, completion: usage.completion_tokens }
        : { requests: 1, estimated: Math.trunc(estimate) });
      db().query(
        `DELETE FROM free_router_usage WHERE day NOT IN
           (SELECT DISTINCT day FROM free_router_usage ORDER BY day DESC LIMIT ?1)`,
      ).run(USAGE_DAYS_KEPT);
    },
    budgetTake(channel, body, day = utcDay()) {
      const cap = channel.dailyNeurons;
      if (!cap) return true;
      const row = db().query("SELECT neurons FROM free_router_usage WHERE day = ?1 AND channel = ?2")
        .get(day, channel.id) as { neurons: number } | null;
      const cost = neuronsEstimate(body);
      if ((row?.neurons ?? 0) + cost > cap) return false;
      upsert(day, channel.id, { neurons: cost });
      return true;
    },
    rows(day) {
      const rows = db().query(
        `SELECT channel, requests, prompt_tokens, completion_tokens, estimated_tokens
           FROM free_router_usage WHERE day = ?1`,
      ).all(day) as UsageRow[];
      return new Map(rows.map((row) => [row.channel, row]));
    },
  };
}

/** Today's report, in the shape the picker and the hub already read (`FreeUsageReport`). */
export function freeUsageReport(
  store: FreeUsageStore,
  day = utcDay(),
  benched: (channelId: string) => string | null = () => null,
): FreeUsageReport {
  const rows = store.rows(day);
  const channels: FreeUsageChannel[] = FREE_CHANNELS.map((channel) => {
    const row = rows.get(channel.id);
    const requests = row?.requests ?? 0;
    const estimated = row?.estimated_tokens ?? 0;
    const tokens = (row?.prompt_tokens ?? 0) + (row?.completion_tokens ?? 0) + estimated;
    const cap = channel.cap ?? null;
    const remaining = cap ? Math.max(0, cap.limit - (cap.unit === "tokens" ? tokens : requests)) : null;
    return { id: channel.id, requests, tokens, estimated, cap, remaining, benched: benched(channel.id) };
  });
  return { day, total_tokens: channels.reduce((sum, c) => sum + c.tokens, 0), channels };
}
