/**
 * What a native `spawn_agent` child spends: the ledger row of each turn and the
 * ceiling that stops it (card df4e63d5).
 *
 * WHY. 42 children of one chat burned ~238 USD in two days and nothing showed:
 * their turns lived only in `messages`, so no `usage_records` row, no project
 * under `/api/live`, no alarm. Each finished turn now files one row (the
 * project is the child's cwd), and a child, or the chain of grandchildren under
 * it, that passes its ceiling is stopped and the parent is told.
 *
 * ON A NODE. A child running on a paired node has no messages here: its spend
 * is what the node's run report says (`recordRemoteChildSpend`), counted with
 * the other children of the chat that started it.
 *
 * WHO READS THE ROWS. The row is the ledger's record of a child's spend. The
 * per-project totals (`project-usage`, `project-calls`, `person-usage`) skip
 * `purpose = 'subagent'` on purpose: the same turn already counts there from
 * `messages`, and reading both doubled it. The hub's `/api/live` lives outside
 * this repo and also counts `messages`, so a child's project shows there with
 * no help from this row.
 */
import type { Database } from "bun:sqlite";
import type { StoredMessage } from "../types";
import { modelPrice } from "../../shared/model-pricing";
import { isLimitUnit, normalizeLimitUnit, type LimitUnit } from "../usage/project-limit";
import { lastPointsPerUsd, sharedProjectQuota } from "../usage/project-quota";
import { spendWords } from "../../shared/usage-amount";
import { DEFAULT_SUBAGENT_CAPS_PCT } from "../../shared/setting-defaults";

/**
 * THE UNIT. The ceilings are written in the unit the person chose (card af683036),
 * the same three as the project brake (`usage/project-limit.ts`): `pct` (the
 * default; 1% = 1 point of one account's week, measured from the quota history
 * the way the projects are), `points` (the same number) and `currency` (USD, for
 * accounts billed by use). `0` turns a ceiling off.
 *
 * DEFAULTS IN PERCENT were set from the old dollar values: 4, 10 and 12 points
 * for 15, 40 and 50 USD. That was never a rate to measure with (a point is worth
 * far more than the 4 USD it assumed). The old numbers stay for `currency`.
 */
export type CapUnit = LimitUnit;
export const DEFAULT_CAPS = {
  currency: { child: 15, chain: 40, parent: 50 },
  pct: DEFAULT_SUBAGENT_CAPS_PCT,
} as const;
export const PARENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SpendCaps { unit?: CapUnit; child: number; chain: number; parent?: number }

function envNumber(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The ceilings in force: environment first, then Settings (`app_settings`), then
 * the defaults of the unit. Env names: `TOPICS_SUBAGENT_CAP_UNIT`, and per
 * ceiling `TOPICS_SUBAGENT_{CAP,CHAIN_CAP,PARENT_CAP}_{PCT,USD}` (the suffix
 * must match the unit in force; the USD ones are the original names).
 */
export function subagentCaps(db: Database): Required<SpendCaps> {
  type CapRow = { u: string | null; c: number | null; h: number | null; p: number | null };
  let row = null as CapRow | null;
  try { row = db.query("SELECT subagent_cap_unit u, subagent_child_cap c, subagent_chain_cap h, subagent_parent_cap p FROM app_settings WHERE id = 1").get() as CapRow | null; } catch { /* no column: defaults */ }
  // A deployment that still sets the original dollar variables keeps meaning dollars until a unit is chosen.
  const legacyUsdEnv = ["TOPICS_SUBAGENT_CAP_USD", "TOPICS_SUBAGENT_CHAIN_CAP_USD", "TOPICS_SUBAGENT_PARENT_CAP_USD"].some((n) => envNumber(n) !== null);
  const envUnit = process.env.TOPICS_SUBAGENT_CAP_UNIT;
  const asked = isLimitUnit(envUnit) ? envUnit : isLimitUnit(row?.u) ? row?.u : legacyUsdEnv ? "currency" : "pct";
  const unit = normalizeLimitUnit(asked);
  const suffix = unit === "currency" ? "USD" : "PCT";
  const pick = (env: string, stored: number | null | undefined, fallback: number): number =>
    envNumber(`${env}_${suffix}`) ?? (typeof stored === "number" && Number.isFinite(stored) && stored >= 0 ? stored : fallback);
  const d = DEFAULT_CAPS[unit === "currency" ? "currency" : "pct"];
  return {
    unit,
    child: pick("TOPICS_SUBAGENT_CAP", row?.c, d.child),
    chain: pick("TOPICS_SUBAGENT_CHAIN_CAP", row?.h, d.chain),
    parent: pick("TOPICS_SUBAGENT_PARENT_CAP", row?.p, d.parent),
  };
}

/** One row in `usage_records` for the assistant rows of a finished turn. Returns whether it wrote. */
export function recordChildTurnUsage(
  db: Database,
  child: { sessionKey: string; cwd: string | null; model: string | null },
  rows: StoredMessage[],
): boolean {
  let prompt = 0, completion = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, cents = 0;
  let model = child.model;
  for (const m of rows) {
    prompt += m.usagePromptTokens ?? 0;
    completion += m.usageCompletionTokens ?? 0;
    cacheRead += m.cacheReadTokens ?? 0;
    cacheWrite += m.cacheCreationTokens ?? 0;
    cacheWrite1h += m.cacheCreation1hTokens ?? 0;
    cents += m.costCents ?? 0;
    if ((m as { model?: string }).model) model = (m as { model?: string }).model ?? model;
  }
  if (prompt + completion === 0) return false;
  db.query(
    `INSERT INTO usage_records (timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd,
       purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, measured, project_path)
     VALUES (?, ?, (SELECT id FROM topics WHERE session_key = ?), ?, ?, ?, ?, ?, 'subagent', 'topics', ?, ?, ?, 1, ?)`,
  ).run(
    Date.now(), child.sessionKey, child.sessionKey, model ?? "unknown", prompt, completion, prompt + completion,
    cents / 100, cacheRead, cacheWrite, cacheWrite1h, child.cwd,
  );
  return true;
}

const lastRatio = new WeakMap<Database, number>();

/**
 * Points of the week per unit of token weight, read from what the account really
 * lost (the shared project reading). A reading that cannot tell keeps the last
 * ratio that could; null when there never was one.
 */
function pointsPerWeight(db: Database): number | null {
  const rows = sharedProjectQuota(db)?.data.projects ?? [];
  const points = rows.reduce((t, r) => t + (r.points7d ?? 0), 0);
  const weight = rows.reduce((t, r) => t + r.weighted7d, 0);
  if (points > 0 && weight > 0) lastRatio.set(db, points / weight);
  return lastRatio.get(db) ?? null;
}

/** What a node says its run has spent so far, absolute (`NodeRunReport.usage`). */
export interface RemoteRunUsage { tokens: number; cacheReadTokens: number; costCents: number }

/**
 * Files what a node child spent since its previous report. The same report twice files nothing.
 * The node counts per run, so the rise is measured within `runId`: a follow-up starts again from zero.
 */
export function recordRemoteChildSpend(db: Database, subagentId: string, usage: RemoteRunUsage, nowMs: number = Date.now(), runId: string | null = null): void {
  const seen = db.query(`SELECT COALESCE(SUM(cents), 0) c, COALESCE(SUM(tokens), 0) t, COALESCE(SUM(cache_read_tokens), 0) r
    FROM subagent_remote_spend WHERE subagent_id = ? AND (? IS NULL OR run_id IS NULL OR run_id = ?)`).get(subagentId, runId, runId) as { c: number; t: number; r: number };
  const cents = Math.max(0, usage.costCents - seen.c);
  const tokens = Math.max(0, usage.tokens - seen.t);
  const cacheRead = Math.max(0, usage.cacheReadTokens - seen.r);
  if (cents + tokens + cacheRead === 0) return;
  db.query("INSERT INTO subagent_remote_spend (subagent_id, at, cents, tokens, cache_read_tokens, run_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(subagentId, nowMs, cents, tokens, cacheRead, runId);
}

/**
 * The spend of the node children started by these sessions. A report does not
 * split output from input, so the weight comes from the cost: Claude's prices
 * are in the same proportions `weighTokens` uses (output 5x, cache write 1.25x,
 * cache read about 0.1x), so cost over the input price IS the weight. With no
 * price or no cost, the tokens at weight 1 are the floor.
 */
function remoteSpent(db: Database, parentKeys: string[], sinceMs = 0): { cents: number; weight: number; tokens: number } {
  const rows = db.query(`SELECT s.model model, SUM(r.cents) c, SUM(r.tokens) t, SUM(r.cache_read_tokens) cr
    FROM subagents s JOIN subagent_remote_spend r ON r.subagent_id = s.id
    WHERE s.parent_session_key IN (${parentKeys.map(() => "?").join(",")}) AND r.at >= ? GROUP BY s.model`)
    .all(...parentKeys, sinceMs) as Array<{ model: string | null; c: number; t: number; cr: number }>;
  let cents = 0, weight = 0, tokens = 0;
  for (const r of rows) {
    const inputPrice = r.model ? modelPrice(r.model)?.input : undefined;
    cents += r.c;
    tokens += r.t;
    weight += Math.max(r.t + 0.1 * r.cr, inputPrice ? (r.c / 100 / inputPrice) * 1_000_000 : 0);
  }
  return { cents, weight, tokens };
}

/**
 * What these sessions spent, plus the node children `remoteParents` started, in
 * the unit of the ceiling. Local spend is read from `messages`: the same tokens
 * and cost the ledger row of a turn (`purpose = 'subagent'`) is filed from at the
 * turn's end, but live, so a turn that runs long is stopped while it runs.
 * Points: the tokens weighed like the quota history weighs them, times the points
 * the account lost per weight over the week. Null while that was never measured:
 * a fixed exchange rate invents a figure and stops chats that spent little.
 */
function spent(db: Database, unit: CapUnit, sessionKeys: string[], sinceMs?: number, remoteParents: string[] = sessionKeys): number | null {
  const marks = sessionKeys.map(() => "?").join(",");
  const since = sinceMs === undefined ? "" : " AND timestamp >= ?";
  const r = db.query(`SELECT COALESCE(SUM(cost_cents), 0) c,
      COALESCE(SUM(MAX(0, COALESCE(usage_prompt_tokens,0) - COALESCE(cache_read_tokens,0) - COALESCE(cache_creation_tokens,0))
        + 5 * COALESCE(usage_completion_tokens,0) + 1.25 * COALESCE(cache_creation_tokens,0) + 0.1 * COALESCE(cache_read_tokens,0)), 0) w
    FROM messages WHERE role = 'assistant' AND session_key IN (${marks})${since}`).get(...sessionKeys, ...(sinceMs === undefined ? [] : [new Date(sinceMs).toISOString()])) as { c: number; w: number };
  const remote = remoteSpent(db, remoteParents, sinceMs);
  if (unit === "currency") return (r.c + remote.cents) / 100;
  const ratio = pointsPerWeight(db);
  // The weight here is `weighTokens`, the same the shared reading uses.
  return ratio === null ? null : (r.w + remote.weight) * ratio;
}

/** The session keys of every native descendant under `sessionKey`, itself excluded. */
function descendants(db: Database, sessionKey: string): string[] {
  const out: string[] = [];
  const seen = new Set([sessionKey]);
  let frontier = [sessionKey];
  while (frontier.length > 0) {
    const marks = frontier.map(() => "?").join(",");
    const rows = db.query(`SELECT session_key sk FROM subagents WHERE parent_session_key IN (${marks}) AND session_key IS NOT NULL`).all(...frontier) as Array<{ sk: string }>;
    frontier = [];
    for (const r of rows) if (!seen.has(r.sk)) { seen.add(r.sk); out.push(r.sk); frontier.push(r.sk); }
  }
  return out;
}

/** The chat that started the chain: the first ancestor that is not a child. */
function chatAbove(db: Database, sessionKey: string): string | null {
  const top = chainRoot(db, sessionKey);
  const r = db.query("SELECT parent_session_key p FROM subagents WHERE session_key = ?").get(top) as { p: string | null } | null;
  return r?.p ?? null;
}

/** The root of the chain: the topmost ancestor that is itself a child (the chat above it is not one). */
function chainRoot(db: Database, sessionKey: string): string {
  let cur = sessionKey;
  for (let i = 0; i < 32; i++) {
    const r = db.query("SELECT parent_session_key p FROM subagents WHERE session_key = ?").get(cur) as { p: string | null } | null;
    if (!r?.p) break;
    const parentIsChild = db.query("SELECT 1 x FROM subagents WHERE session_key = ?").get(r.p);
    if (!parentIsChild) break;
    cur = r.p;
  }
  return cur;
}

export interface CapVerdict { over: boolean; detail: string }

const fmt = (n: number): string => `${Number(n.toFixed(1))}%`;

/** The tokens these sessions read fresh and produced: what is said when no rate can turn a currency ceiling into quota. */
function tokensOf(db: Database, sessionKeys: string[], sinceMs = 0, remoteParents: string[] = sessionKeys): number {
  const r = db.query(`SELECT COALESCE(SUM(MAX(0, COALESCE(usage_prompt_tokens,0) - COALESCE(cache_read_tokens,0)) + COALESCE(usage_completion_tokens,0)), 0) n
    FROM messages WHERE role = 'assistant' AND session_key IN (${sessionKeys.map(() => "?").join(",")}) AND timestamp >= ?`).get(...sessionKeys, new Date(sinceMs).toISOString()) as { n: number };
  return r.n + remoteSpent(db, remoteParents, sinceMs).tokens;
}

/** The sentence the parent reads: never money, whatever unit the ceiling is saved in. */
function capDetail(db: Database, unit: CapUnit, scope: string, used: number, cap: number, sessionKeys: string[], sinceMs?: number, remoteParents?: string[]): string {
  let figures = `: ${fmt(used)} of the week (ceiling ${fmt(cap)})`;
  if (unit === "currency") {
    const pointsPerUsd = lastPointsPerUsd(db);
    // The tokens are a second sum over `messages`: read only when they are what gets said.
    const tokens = pointsPerUsd === null ? tokensOf(db, sessionKeys, sinceMs, remoteParents) : null;
    const w = spendWords({ spentCents: used * 100, capCents: cap * 100, tokens, pointsPerUsd }, "en");
    figures = w.spent && w.cap ? `: ${w.spent} (ceiling ${w.cap})` : "";
  }
  return `sub-agent ceiling ${scope} reached${figures}. To go on, the parent chat can raise it: send_to_agent with raise_cap:true`;
}

/** One unblock of a parent chat: its ceilings are multiplied by 1 + steps for the next 24 hours. Same gesture as "Continua" on a project. */
export function raiseSpendCap(db: Database, ownerSessionKey: string, nowMs: number = Date.now()): number {
  // The owner may itself be a child: the ceilings belong to the chat above the chain.
  const parentSessionKey = chatAbove(db, ownerSessionKey) ?? ownerSessionKey;
  const prev = raisedSteps(db, parentSessionKey, nowMs);
  db.query(`INSERT INTO subagent_cap_raise (parent_session_key, steps, raised_at) VALUES (?, ?, ?)
    ON CONFLICT(parent_session_key) DO UPDATE SET steps = excluded.steps, raised_at = excluded.raised_at`).run(parentSessionKey, prev + 1, nowMs);
  return prev + 1;
}

function raisedSteps(db: Database, parentSessionKey: string | null, nowMs: number = Date.now()): number {
  if (!parentSessionKey) return 0;
  try {
    const r = db.query("SELECT steps, raised_at at FROM subagent_cap_raise WHERE parent_session_key = ?").get(parentSessionKey) as { steps: number; at: number } | null;
    return r && nowMs - r.at < PARENT_WINDOW_MS ? r.steps : 0;
  } catch { return 0; }
}

/**
 * Whether the child, or the chain it belongs to, is past its ceiling. The
 * child's own spend counts with its descendants: a grandchild's burn is its
 * parent's too, so a chain cannot slip under a per-child ceiling by fanning out.
 */
export function spendCapVerdict(db: Database, sessionKey: string, given?: SpendCaps): CapVerdict {
  const caps = given ?? subagentCaps(db);
  const unit: CapUnit = caps.unit ?? "currency";
  const chat = chatAbove(db, sessionKey);
  const mult = 1 + raisedSteps(db, chat);
  if (caps.child > 0) {
    const keys = [sessionKey, ...descendants(db, sessionKey)];
    const own = spent(db, unit, keys);
    if (own !== null && own > caps.child * mult) return { over: true, detail: capDetail(db, unit, "per sub-agent, grandchildren included", own, caps.child * mult, keys) };
  }
  if (caps.chain > 0) {
    const root = chainRoot(db, sessionKey);
    const keys = [root, ...descendants(db, root)];
    const total = spent(db, unit, keys);
    if (total !== null && total > caps.chain * mult) return { over: true, detail: capDetail(db, unit, "per chain of sub-agents", total, caps.chain * mult, keys) };
  }
  return chat ? parentVerdict(db, unit, chat, (caps.parent ?? 0) * mult) : { over: false, detail: "" };
}

/** Whether all the sub-agents of one chat, node children included, passed its ceiling over the last 24 hours. */
function parentVerdict(db: Database, unit: CapUnit, chat: string, cap: number): CapVerdict {
  if (cap > 0) {
    const keys = descendants(db, chat);
    const remoteParents = [chat, ...keys];
    const since = Date.now() - PARENT_WINDOW_MS;
    const total = spent(db, unit, keys, since, remoteParents);
    if (total !== null && total > cap) return { over: true, detail: capDetail(db, unit, "per parent chat in 24 hours", total, cap, keys, since, remoteParents) };
  }
  return { over: false, detail: "" };
}

/**
 * The same verdict asked before a child exists: may `parentSessionKey` start
 * one more? A parent that is itself a child answers with its own ceilings.
 */
export function spawnCapVerdict(db: Database, parentSessionKey: string, given?: SpendCaps): CapVerdict {
  if (db.query("SELECT 1 x FROM subagents WHERE session_key = ?").get(parentSessionKey)) return spendCapVerdict(db, parentSessionKey, given);
  const caps = given ?? subagentCaps(db);
  return parentVerdict(db, caps.unit ?? "currency", parentSessionKey, (caps.parent ?? 0) * (1 + raisedSteps(db, parentSessionKey)));
}
