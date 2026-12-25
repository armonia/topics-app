/**
 * THE SHAPE OF "WHAT HAS THIS COST", written ONCE for both sides.
 *
 * The query lives on the server (`server/usage/project-usage.ts`) and the panel
 * that draws it lives in the client (`components/Sidebar/ProjectUsagePanel`).
 * Both need the same record, and copying it into the client is exactly what
 * `tests/unit/no-type-mirrors.test.ts` refuses: two copies of one contract are
 * two things that drift, and the drift shows up as a number rendered from a
 * field the server stopped sending.
 *
 * THE CAVEATS ARE PART OF THE TYPE, not of a README. Every field that can be
 * absent, partial or unpriceable says so here, because whoever renders it has
 * to render that fact too - see `partial`.
 */

/** One project's consumption inside the requested window. */
export interface ProjectUsageRow {
  /** `projectIdForPath(projectPath)` - the same key `tasks` rows carry, so the
   *  two halves of the union land on one row instead of two. */
  projectId: string;
  /**
   * Absolute path, when a `topics` row named one. `null` = only board rows
   * exist for this id and the path is not recoverable from `tasks`, which
   * stores the id.
   */
  projectPath: string | null;
  /** Cost-equivalent tokens from chats (`messages`). */
  chatTokens: number;
  /** Cost-equivalent tokens from dispatched board work (`tasks`). */
  taskTokens: number;
  /** `chatTokens + taskTokens`. */
  totalTokens: number;
  /** Dollars, from PRICED message rows only. See `ProjectUsageCost.excluded`. */
  costUsd: number;
  /** Message rows in the window for this project. */
  messageCount: number;
  /** Task rows in the window for this project. */
  taskCount: number;
  /**
   * Message rows carrying a cost that was NOT added to `costUsd` because it was
   * recorded before the cache split. `> 0` means THIS row's money is
   * understated, not just the total.
   */
  unpricedMessages: number;
  /**
   * Message rows whose cost is an ESTIMATE: Haiku 5.5 turns over 100k tokens of
   * prompt, repriced after the fact without their calls one by one (migration
   * 20261024180000). Included in `costUsd`, as an upper bound.
   */
  estimatedMessages: number;
}

/** What the money figure does not include, and why. */
export interface ProjectUsageCost {
  currency: 'usd';
  /**
   * TRUE whenever some consumption in this payload carries no price. True in
   * practice on any window holding board work, because task tokens are
   * structurally unpriceable. Do not present `costUsd` as "the bill" while this
   * is set.
   */
  partial: boolean;
  excluded: {
    /** Cost-equivalent tokens from `tasks`: real consumption, no price. */
    taskTokens: number;
    /** Message rows whose recorded cost is inflated and was left out. */
    messages: number;
    /** Models seen running that are absent from the price table; their turns
     *  were billed at zero. Same list as `status.server.unpricedModels`. */
    models: string[];
  };
  /** Dollars inside the total that are an upper-bound estimate, and how many messages carry them. */
  estimated: { messages: number; usd: number };
}

/** What `projectUsage()` computes, before the route wraps it. */
export interface ProjectUsageResult {
  /** Sorted by `totalTokens`, descending. */
  projects: ProjectUsageRow[];
  totals: {
    chatTokens: number;
    taskTokens: number;
    totalTokens: number;
    costUsd: number;
  };
  cost: ProjectUsageCost;
  /**
   * Calls made OUTSIDE any chat (card titles, judges, commit messages), from
   * `usage_records`. They belong to no project, so they are not in `projects`
   * or `totals`: summing them there would hide them again. A call that
   * answered a chat (a fallback reply) is in that chat's project instead.
   */
  sideCalls: SideCallUsage;
}

/** The side-call ledger over the same window, by what the calls were for. */
export interface SideCallUsage {
  /** Every call, measured or not, failed or not. */
  calls: number;
  /** Calls whose provider reported no usage: in `calls`, not in `costUsd`. */
  unmeasured: number;
  /** Measured calls on a model without a price: in `calls`, not in `costUsd`. */
  unpriced: number;
  /** Calls that failed (an exit code, an error): in `calls`. */
  failed: number;
  /** The priced calls only: a floor when `unmeasured` or `unpriced` is above zero. */
  costUsd: number;
  /** Sorted by `costUsd`, descending. */
  byPurpose: { purpose: string; calls: number; unmeasured: number; costUsd: number; tokens: number }[];
}

/**
 * What `GET /api/usage/projects` answers: the result plus the two facts only
 * the route knows - which window was asked for, and how old the reading is.
 *
 * `cachedAt` is not decoration: the route reuses a reading for a minute, so a
 * surface that shows the number has to be able to say when it was taken.
 */
export interface ProjectUsageResponse extends ProjectUsageResult {
  /** Echoed back exactly as it arrived. */
  range: string;
  /** ISO instant of the server-side read this answer came from. */
  cachedAt: string;
}

/** One session's token totals, from the native runtime's in-memory registry. */
export interface SessionUsageRow {
  /** `topic:<first 8 chars>` for a chat; the terminal session id otherwise. */
  sessionKey: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  /** A SUBSET of `cacheWriteTokens`, not another addend. */
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  /** input + output + cacheWrite. Cache reads are excluded. */
  billableTokens: number;
}

/**
 * What `GET /api/usage/sessions` answers.
 *
 * ABSENT IS NOT ZERO, and `absentMeansUnmeasured` is there to say so in the
 * payload. The registry is capped at 200 with oldest-out eviction and lives as
 * long as the process: a session evicted, or run before this boot, or never
 * routed through the native runtime, simply is not in the array. A row of zeros
 * would claim "measured, and it cost nothing", which is a different statement
 * and a false one.
 */
export interface SessionUsageResponse {
  sessions: SessionUsageRow[];
  source: 'native-runtime';
  absentMeansUnmeasured: true;
}

/**
 * One project's share of the weekly Claude quota (project quota
 *, USAGE-31): 100 points = one whole
 * account for one week, the same unit `server/usage/person-usage.ts` reports
 * per person, grouped by project instead.
 */

/** The unit a project's limit is written in: a share of one account's week, quota points, or money (cents). */
export type QuotaLimitUnit = 'pct' | 'points' | 'currency';
/** The units a person is OFFERED: `points` is the same number as `pct`, and a `currency` limit is an old one that still holds until its owner writes a share. */
export const QUOTA_LIMIT_UNITS: readonly QuotaLimitUnit[] = ['pct'];

/** What a unit control lists: the share, and the old money limit only while it is the one in force. */
export function offeredQuotaUnits(current: QuotaLimitUnit): readonly QuotaLimitUnit[] {
  return current === 'currency' ? ['currency', ...QUOTA_LIMIT_UNITS] : QUOTA_LIMIT_UNITS;
}

/** The steps the project menu's limit selector offers per unit (`null` = no limit; currency in cents). One list for the route that validates and the menu that draws. */
export const QUOTA_LIMIT_CHOICES: Record<QuotaLimitUnit, ReadonlyArray<number | null>> = {
  pct: [null, 5, 10, 20, 30, 40, 50, 75, 100],
  points: [null, 5, 10, 15, 20, 30],
  currency: [null, 500, 1000, 2500, 5000, 10000],
};

/** Where a call came from, so a project's points can be read as "who spent them". */
export type QuotaSurface =
  /** A board card's own agent. */
  | 'card'
  /** A person's chat. */
  | 'chat'
  /** A subagent a card's agent started. */
  | 'cardSubagent'
  /** A subagent a chat's agent started. */
  | 'chatSubagent'
  /** A Claude Code session Topics never opened (a terminal, another tool). */
  | 'outside'
  /** A one-shot call (a title, a judge) made on behalf of a chat. */
  | 'single';

/** The two families every usage view splits into: the person's own hand-driven harness, and all the work Topics runs on its own. */
export type UsageFamily = 'personal' | 'topics';
export const USAGE_FAMILIES: readonly UsageFamily[] = ['personal', 'topics'];

/**
 * THE ONE RULE: a call is personal when a human opened the session and nothing
 * automatic started it (no card, cron, agent run or channel). A card or its
 * subagent is automatic by surface; a chat is automatic when the system made it
 * or a channel (Jarvis on a messaging app) drives it; a session Topics never
 * opened (a terminal, jcode, Codex) is the person's.
 */
export function usageFamily(surface: QuotaSurface, automatedChat: boolean): UsageFamily {
  if (surface === 'card' || surface === 'cardSubagent') return 'topics';
  return automatedChat ? 'topics' : 'personal';
}

export const QUOTA_SURFACES: readonly QuotaSurface[] = ['card', 'chat', 'cardSubagent', 'chatSubagent', 'single', 'outside'];

export interface QuotaPoints { points24h: number | null; points7d: number | null }

/** One of the chats (or cards) that spent the most inside a project. */
export interface QuotaChatRow extends QuotaPoints {
  /** The topic id, so the row can link to the chat. */
  topicId: string;
  title: string;
  /** `card` when the chat is a board card's agent, `chat` otherwise. */
  surface: 'card' | 'chat';
  /** The model the chat is set to, `null` when it follows the default. */
  model?: string | null;
}

export interface ProjectQuotaRow extends QuotaPoints {
  /** `projectIdForPath(path)` of the project's own folder (a worktree folds onto it). `null` = outside any project. */
  projectId: string | null;
  /** The project's own folder; `null` for the "outside projects" bucket. */
  projectPath: string | null;
  /** Cost-weighted spend (list price, micro-dollars): the share of the hour's points the calls split. */
  weighted24h: number;
  weighted7d: number;
  /** The 24h limit in points; `null` = no limit (or the "outside projects" bucket, which has none). */
  limit: number | null;
  /** The unit the limit is written in; the person's own, else the default of Settings. */
  limitUnit: 'pct' | 'points' | 'currency';
  /** The limit as the person wrote it, in `limitUnit`; `null` = no limit. */
  limitValue: number | null;
  /**
   * What the brake measures against `limit` (points, or cents for `currency`): the last 24h
   * WITHOUT the sessions outside Topics, which the pause cannot stop. `null` = unreadable.
   */
  measured24h: number | null;
  /** The brake's two measures, without the sessions outside Topics: points, and cents at list price. */
  brakePoints24h: number | null;
  brakeCents24h: number;
  /** Points per surface, every surface present. */
  surfaces: Record<QuotaSurface, QuotaPoints>;
  /** The same points split in the two families: personal (hand-driven) and Topics (automatic, Jarvis included). */
  families?: Record<UsageFamily, QuotaPoints>;
  /** The heaviest chats by 24h points, then 7d points. */
  topChats: QuotaChatRow[];
}

export interface ProjectQuotaResult {
  /** `false` when there is no quota history file at all: points are null everywhere, only the weighted spend is real. */
  quotaHistory: boolean;
  /** Registered projects (also the idle ones, so their limit shows) and the "outside" bucket, heaviest first. */
  projects: ProjectQuotaRow[];
  /** Points of the last 24 h per chat (topic id); read by the consumption tree, not sent by the quota route. */
  chatPoints24h?: Record<string, number>;
}

/** What `GET /api/usage/projects/quota` answers. */
export interface ProjectQuotaResponse extends ProjectQuotaResult {
  cachedAt: string;
}

/** One Topics project in `GET /api/usage/weekly-budgets` (USAGE-33): its share of the Claude week against the cap in force. */
export interface WeeklyBudgetRow {
  projectId: string;
  path: string;
  /** The usage hub's project this folder spends. */
  hubProject: string;
  /** Share of the Claude week used, in percent. */
  usedPct: number;
  /** The cap in force now, in percent of the week. */
  capPct: number;
  /** The cap without a temporary raise. */
  baseCapPct: number;
  /** "set" on the hub, "default" (no budget of its own), "raised" until the end of the week. */
  capSource: "set" | "default" | "raised";
  /** When the raise expires (epoch ms), null without one. */
  raisedUntil: number | null;
  over: boolean;
  /** The cap "Raise" offers. */
  suggestedRaisePct: number;
}

export interface WeeklyBudgetsResponse {
  projects: WeeklyBudgetRow[];
  /** With `?session=`: the folder whose week that session spends (a card's board), null when unknown. */
  sessionPath?: string | null;
}
